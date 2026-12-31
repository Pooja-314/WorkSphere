/**
 * Commands for the isolated integration-test environment. See docs/testing/integration-tests.md.
 *
 * Every command except `create` checks `.env.test` first and then runs with only those settings.
 * Every command that uses Docker first confirms that it reaches the local Docker Desktop.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyTestEnv,
  findRepoRoot,
  readTestEnv,
  TEST_ENV_FILE,
  type RawEnv,
} from '../tests/support/testEnv.js';
import {
  runDocker,
  verifyDockerTarget,
  withoutDockerTarget,
  type DockerCli,
} from './docker-target.js';

const COMPOSE_PROJECT = 'worksphere-integration';
const DOCKER_COMMANDS = new Set(['up', 'ps', 'logs', 'prepare', 'test-db', 'down', 'reset']);
const COMPOSE_FILE = 'infra/docker/docker-compose.integration.yml';

/** Fills every placeholder with its own random value; the same placeholder gets the same value. */
export function fillTemplate(template: string): string {
  const values = new Map<string, string>();
  return template
    .split('\n')
    .map((line) =>
      line.startsWith('#')
        ? line
        : line.replace(/replace_with_\w+/g, (name) => {
            if (!values.has(name)) values.set(name, crypto.randomBytes(32).toString('hex'));
            return values.get(name)!;
          }),
    )
    .join('\n');
}

/** Compose arguments that always name the verified context and this project. */
export function composeArgs(context: string, args: string[]): string[] {
  return [
    '--context',
    context,
    'compose',
    '-p',
    COMPOSE_PROJECT,
    '--env-file',
    TEST_ENV_FILE,
    '-f',
    COMPOSE_FILE,
    ...args,
  ];
}

export function childEnv(env: RawEnv, root: string, base = process.env): NodeJS.ProcessEnv {
  const target = withoutDockerTarget(base);
  for (const key of Object.keys(target)) {
    if (key.toUpperCase().startsWith('COMPOSE_')) delete target[key];
  }
  applyTestEnv(env, target, root);
  return target;
}

/** What a command touches outside this file, so that tests can stand in for it on any system. */
export interface Host {
  root: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  docker: DockerCli;
  run: (program: string, args: string[], env: NodeJS.ProcessEnv) => number | null;
}

const thisComputer = (): Host => {
  const root = findRepoRoot();
  return {
    root,
    env: process.env,
    platform: process.platform,
    docker: runDocker,
    run: (program, args, env) => {
      const result = spawnSync(program, args, { cwd: root, env, stdio: 'inherit' });
      if (result.error) throw result.error;
      return result.status;
    },
  };
};

export function main(command: string | undefined, host: Host = thisComputer()): void {
  const { root } = host;
  const file = path.join(root, TEST_ENV_FILE);

  if (command === 'create') {
    const content = fillTemplate(fs.readFileSync(`${file}.example`, 'utf8'));
    try {
      fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Error(`REFUSED: ${TEST_ENV_FILE} already exists and was not changed.`);
    }
    readTestEnv(root);
    process.stdout.write(`Created ${TEST_ENV_FILE} with random values.\n`);
    return;
  }

  const env = readTestEnv(root);
  const run = (program: string, args: string[]) => {
    if (host.run(program, args, childEnv(env, root, host.env)) !== 0) {
      throw new Error(`Stopped: "${path.basename(program)} ${args.at(-1)}" failed.`);
    }
  };
  const node = (script: string, ...args: string[]) => run(process.execPath, [script, ...args]);
  // Checked once, before the first step of a command, and then used for every step
  const context = DOCKER_COMMANDS.has(command ?? '')
    ? verifyDockerTarget(host.env, host.platform, host.docker)
    : '';
  const compose = (...args: string[]) => run('docker', composeArgs(context, args));
  const bootstrapSql = (name: string) =>
    compose(
      ...['exec', '-T', 'postgres', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1'],
      ...['-U', env.POSTGRES_BOOTSTRAP_USER!, '-d', env.POSTGRES_DB!],
      ...['-f', `/opt/worksphere/${name}`],
    );

  switch (command) {
    case 'check':
      process.stdout.write(
        `${TEST_ENV_FILE} is safe to use. Nothing was contacted.\n` +
          `  PostgreSQL  ${env.POSTGRES_HOST}:${env.POSTGRES_PORT}/${env.POSTGRES_DB}\n` +
          `  Redis       port ${env.REDIS_PORT}\n` +
          `  Mailpit     ports ${env.SMTP_PORT} and ${env.MAILPIT_UI_PORT}\n` +
          `  MinIO       ports ${env.STORAGE_PORT} and ${env.STORAGE_CONSOLE_PORT}\n`,
      );
      return;
    case 'up':
      return compose('up', '--detach', '--wait');
    case 'ps':
      return compose('ps', '--all');
    case 'logs':
      return compose('logs', '--tail', '200');
    case 'down':
      return compose('--profile', 'runner', 'down');
    case 'reset':
      // Removes only the volumes declared in the integration Compose file
      return compose('--profile', 'runner', 'down', '--volumes');
    case 'prepare':
      node('tests/support/verify-server.mjs');
      node('node_modules/prisma/build/index.js', 'migrate', 'deploy');
      bootstrapSql('02-apply-definer-ownership.sql');
      node('infra/deploy/check-migrations.mjs', 'after');
      bootstrapSql('assert-security.sql');
      node('node_modules/tsx/dist/cli.mjs', 'prisma/seed.ts', '--test-env');
      return;
    case 'test-db':
      compose('--profile', 'runner', 'build', 'db-tests');
      return compose('--profile', 'runner', 'run', '--rm', 'db-tests');
    default:
      throw new Error(
        'Usage: tsx scripts/test-env.ts create|check|up|ps|logs|prepare|test-db|down|reset',
      );
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === 'test-env.ts') {
  try {
    main(process.argv[2]);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
