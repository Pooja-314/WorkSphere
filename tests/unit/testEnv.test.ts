import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import dotenv from 'dotenv';
import { load } from 'js-yaml';
import {
  isLocalEndpoint,
  verifyDockerTarget,
  type DockerCli,
} from '../../scripts/docker-target.js';
import { childEnv, composeArgs, fillTemplate, main, type Host } from '../../scripts/test-env.js';
import { assertDisposable, disposablePrefix } from '../support/disposableDatabase.js';
import {
  applyTestEnv,
  findRepoRoot,
  findTestEnvProblems,
  loadTestEnv,
  readTestEnv,
} from '../support/testEnv.js';

/** No service is contacted by any test in this file. */
const ROOT = findRepoRoot();
const template = fs.readFileSync(path.join(ROOT, '.env.test.example'), 'utf8');
const filled = fillTemplate(template);
const good = dotenv.parse(filled);
const problems = (change: Record<string, string>) => findTestEnvProblems({ ...good, ...change });
const url = (from: string, to: string) => ({
  DATABASE_URL: good.DATABASE_URL!.replace(from, to),
});

const folders: string[] = [];
/** A stand-in repository, so the real `.env` and `.env.test` are never read or written. */
function folder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-test-env-'));
  folders.push(dir);
  fs.writeFileSync(path.join(dir, 'jest.db.config.mjs'), '');
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}
after(() => folders.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

describe('.env.test', () => {
  it('is accepted when created from the template', () => {
    assert.deepEqual(findTestEnvProblems(good), []);
    assert.equal(new Set(filled.match(/[0-9a-f]{64}/g)).size, 13);
  });

  it('is refused while it holds placeholders', () => {
    const found = findTestEnvProblems(dotenv.parse(template));
    assert.ok(found.includes('POSTGRES_APP_PASSWORD still holds a placeholder'));
    assert.ok(found.includes('DATABASE_URL still holds a placeholder'));
  });

  const refused: Array<[string, Record<string, string>, RegExp]> = [
    ['the Windows PostgreSQL port', { POSTGRES_PORT: '5432' }, /must not be 5432/],
    ['a URL to the Windows port', url(':5433', ':5432'), /port in POSTGRES_PORT/],
    ['a URL without a port', url(':5433', ''), /port in POSTGRES_PORT/],
    ['another host', url('127.0.0.1', 'db.example.com'), /host in POSTGRES_HOST/],
    ['a remote POSTGRES_HOST', { POSTGRES_HOST: 'db.example.com' }, /127\.0\.0\.1 or localhost/],
    ['the development database', { POSTGRES_DB: 'worksphere' }, /worksphere_test/],
    ['a URL to the development database', url('/worksphere_test', '/worksphere'), /POSTGRES_DB/],
    ['a host hidden in the options', url('?schema=public', '?host=db.example.com'), /option host/],
    ['another role', url('worksphere_app:', 'worksphere_bootstrap:'), /sign in as worksphere_app/],
    ['another password', url(good.POSTGRES_APP_PASSWORD!, 'other'), /POSTGRES_APP_PASSWORD/],
    ['a missing password', { POSTGRES_BOOTSTRAP_PASSWORD: '' }, /is missing/],
    ['a missing URL', { DATABASE_URL: '' }, /DATABASE_URL is missing/],
    ['the development Redis', { REDIS_PORT: '6379' }, /must not be 6379/],
    ['Redis without the test user', { REDIS_URL: 'redis://127.0.0.1:6380' }, /must sign in as/],
    ['development mail', { SMTP_PORT: '1025' }, /must not be 1025/],
    ['remote mail', { SMTP_HOST: 'smtp.example.com' }, /SMTP_HOST/],
    ['development storage', { STORAGE_PORT: '9000' }, /must not be 9000/],
    ['remote storage', { STORAGE_ENDPOINT: 'https://s3.example.com:9002' }, /STORAGE_ENDPOINT/],
    ['the development analytics', { ANALYTICS_SERVICE_URL: 'http://127.0.0.1:8000' }, /ANALYTICS/],
    ['a real mail provider', { EMAIL_PROVIDER: 'resend' }, /no real email/],
    ['a real provider key', { RESEND_API_KEY: 're_x' }, /must be empty/],
    ['one port used twice', { SMTP_PORT: '8026' }, /its own port/],
    ['another environment', { WORKSPHERE_ENV: 'development' }, /WORKSPHERE_ENV/],
  ];
  for (const [name, change, expected] of refused) {
    it(`is refused with ${name}`, () => {
      assert.match(problems(change).join('\n'), expected);
    });
  }

  it('accepts another free port and test database when every value agrees', () => {
    const moved = filled
      .replaceAll('5433', '5533')
      .replaceAll('/worksphere_test?', '/worksphere_test_b?');
    const env = { ...dotenv.parse(moved), POSTGRES_DB: 'worksphere_test_b' };
    assert.deepEqual(findTestEnvProblems(env), []);
  });

  it('never prints a secret', () => {
    const dir = folder({ '.env.test': filled.replace('POSTGRES_PORT=5433', 'POSTGRES_PORT=5432') });
    assert.throws(
      () => readTestEnv(dir),
      (error: Error) => {
        assert.match(error.message, /REFUSED/);
        assert.doesNotMatch(error.message, /[0-9a-f]{64}/);
        return true;
      },
    );
  });
});

describe('loading', () => {
  it('stops when only a root .env exists, without reading it', () => {
    const dir = folder({ '.env': filled });
    assert.throws(() => readTestEnv(dir), /REFUSED: \.env\.test does not exist/);
  });

  it('removes settings left in the terminal and points dotenv at .env.test', () => {
    const target: NodeJS.ProcessEnv = {
      PATH: 'kept',
      DATABASE_URL: 'postgresql://real',
      PGHOST: 'real',
      PGSERVICE: 'real',
      SUPABASE_PROJECT_REF: 'real',
      WEBHOOK_SIGNING_SECRET: 'real',
    };
    applyTestEnv(good, target, ROOT);
    assert.equal(target.PATH, 'kept');
    assert.equal(target.DATABASE_URL, good.DATABASE_URL);
    assert.ok(!Object.values(target).includes('real'));
    assert.equal(target.DOTENV_CONFIG_PATH, path.join(ROOT, '.env.test'));
  });

  it('finds the repository from a workspace folder', () => {
    assert.equal(findRepoRoot(path.join(ROOT, 'apps', 'api')), ROOT);
    assert.equal(typeof loadTestEnv, 'function');
  });

  it('stops every integration test file that is started without .env.test', () => {
    const files = [
      'apps/api/tests/integration',
      'apps/worker/tests/integration',
      'tests/integration',
    ].flatMap((name) =>
      fs.readdirSync(path.join(ROOT, name)).map((file) => path.join(ROOT, name, file)),
    );
    assert.ok(files.length >= 23);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const firstImport = /^import\s[\s\S]*?;\r?$/m.exec(text)![0];
      assert.match(firstImport, /support\/integration\.js'/, `${file} must import it first`);
      assert.doesNotMatch(text, /dotenv/, file);
      assert.doesNotMatch(text, /127\.0\.0\.1:5432|port: \d+,|PGPORT: '/, file);
    }
  });
});

describe('disposable databases', () => {
  it('accepts only names that a test generated', () => {
    assert.ok(assertDisposable(disposablePrefix('restore')));
    assert.ok(assertDisposable(`${disposablePrefix('restore')}_12`));
    for (const name of ['worksphere', 'worksphere_test', 'postgres', 'ws_restore_test_', '']) {
      assert.throws(() => assertDisposable(name), /REFUSED/);
    }
  });
});

describe('commands', () => {
  const read = (name: string) =>
    load(fs.readFileSync(path.join(ROOT, 'infra/docker', name), 'utf8')) as {
      name: string;
      services: Record<string, { container_name?: string; ports?: string[]; volumes?: string[] }>;
      volumes: Record<string, { name?: string } | null>;
    };
  const test = read('docker-compose.integration.yml');
  const local = read('docker-compose.local.yml');

  it('always name the integration project and ignore COMPOSE_ variables', () => {
    const args = composeArgs('desktop-linux', ['down', '--volumes']);
    assert.deepEqual(args.slice(0, 3), ['--context', 'desktop-linux', 'compose']);
    assert.equal(args[args.indexOf('-p') + 1], 'worksphere-integration');
    assert.equal(args[args.indexOf('--env-file') + 1], '.env.test');
    const env = childEnv(good, ROOT, { COMPOSE_PROJECT_NAME: 'worksphere-local', PATH: 'x' });
    assert.equal(env.COMPOSE_PROJECT_NAME, undefined);
  });

  it('share no project, container, volume or port with the local stack', () => {
    assert.notEqual(test.name, local.name);
    const containers = (file: typeof test) =>
      Object.values(file.services).map((service) => service.container_name);
    for (const name of containers(test)) {
      assert.match(name!, /^worksphere-integration-/);
      assert.ok(!containers(local).includes(name));
    }
    for (const volume of Object.values(test.volumes)) {
      assert.match(volume!.name!, /^worksphere_integration_/);
    }
    for (const service of Object.values(test.services)) {
      for (const port of service.ports ?? []) assert.match(port, /^127\.0\.0\.1:\$\{/);
      for (const volume of service.volumes ?? []) {
        assert.ok(/^(pgdata|redisdata|miniodata):/.test(volume) || volume.endsWith(':ro'), volume);
      }
    }
  });

  it('refuse to do anything without .env.test', () => {
    const dir = folder({ '.env': filled });
    for (const command of ['check', 'up', 'prepare', 'test-db', 'down', 'reset']) {
      const result = spawnSync(
        process.execPath,
        [
          path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'),
          path.join(ROOT, 'scripts/test-env.ts'),
          command,
        ],
        { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: '' } },
      );
      assert.equal(result.status, 1, command);
      assert.match(result.stderr, /REFUSED: \.env\.test does not exist/);
    }
  });

  it('create .env.test once and never overwrite it', () => {
    const dir = folder({ '.env.test.example': template, '.env': 'untouched' });
    const create = () =>
      spawnSync(
        process.execPath,
        [
          path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'),
          path.join(ROOT, 'scripts/test-env.ts'),
          'create',
        ],
        { cwd: dir, encoding: 'utf8' },
      );
    const first = create();
    assert.equal(first.status, 0, first.stderr);
    assert.doesNotMatch(first.stdout, /[0-9a-f]{64}/);
    const content = fs.readFileSync(path.join(dir, '.env.test'), 'utf8');
    assert.deepEqual(findTestEnvProblems(dotenv.parse(content)), []);
    const second = create();
    assert.equal(second.status, 1);
    assert.match(second.stderr, /already exists and was not changed/);
    assert.equal(fs.readFileSync(path.join(dir, '.env.test'), 'utf8'), content);
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'untouched');
  });
});

describe('the Docker target', () => {
  const PIPE = 'npipe:////./pipe/dockerDesktopLinuxEngine';
  interface Machine {
    active: string;
    contexts: Record<string, string>;
    os: string;
    type: string;
    calls: string[][];
  }
  const machine = (over: Partial<Machine> = {}): Machine => ({
    active: 'desktop-linux',
    contexts: { 'desktop-linux': PIPE, default: 'npipe:////./pipe/docker_engine' },
    os: 'Docker Desktop',
    type: 'linux',
    calls: [],
    ...over,
  });
  const cli =
    (state: Machine): DockerCli =>
    (args) => {
      state.calls.push(args);
      const answer = (stdout: string) => ({ status: 0, stdout });
      if (args[1] === 'show') return answer(`${state.active}\n`);
      if (args[1] === 'inspect') {
        const endpoint = state.contexts[args[2]!];
        return endpoint ? answer(JSON.stringify(endpoint)) : { status: 1, stdout: '' };
      }
      if (!state.os) return { status: 1, stdout: '' };
      return answer(JSON.stringify({ os: state.os, type: state.type }));
    };
  const verify = (state: Machine, env = {}, platform: NodeJS.Platform = 'win32') =>
    verifyDockerTarget(env, platform, cli(state));

  it('accepts Docker Desktop and returns the context that was checked', () => {
    const state = machine();
    assert.equal(verify(state), 'desktop-linux');
    assert.deepEqual(state.calls.at(-1)!.slice(0, 3), ['--context', 'desktop-linux', 'info']);
    assert.equal(verify(machine(), { DOCKER_CONTEXT: 'default' }), 'default');
    const mac = machine({
      contexts: { 'desktop-linux': 'unix:///Users/p/.docker/run/docker.sock' },
    });
    assert.equal(verify(mac, {}, 'darwin'), 'desktop-linux');
  });

  const remote = {
    server: 'ssh://deploy@prod.example.com',
    tcp: 'tcp://10.0.0.5:2376',
    loopback: 'tcp://127.0.0.1:2375',
    pipe: 'npipe:////prod-server/pipe/docker_engine',
  };
  for (const name of Object.keys(remote)) {
    it(`refuses a remote context, both active and from DOCKER_CONTEXT: ${name}`, () => {
      const contexts = { ...machine().contexts, ...remote };
      for (const [state, env] of [
        [machine({ contexts, active: name }), {}],
        [machine({ contexts }), { DOCKER_CONTEXT: name }],
      ] as const) {
        assert.throws(() => verify(state, env), /REFUSED: .*does not point to this computer/);
        // The remote engine itself was never contacted
        assert.ok(!state.calls.some((args) => args.includes('info')));
      }
    });
  }

  it('refuses DOCKER_HOST before running any command, and does not repeat its value', () => {
    for (const env of [
      { DOCKER_HOST: 'ssh://deploy@prod.example.com' },
      { docker_host: 'tcp://user:secret@10.0.0.5:2375' },
      { DOCKER_HOST: PIPE },
    ]) {
      const state = machine();
      assert.throws(
        () => verify(state, env),
        (error: Error) => /DOCKER_HOST is set/.test(error.message) && !/@/.test(error.message),
      );
      assert.deepEqual(state.calls, []);
    }
  });

  const unverified: Array<[string, Machine, NodeJS.ProcessEnv, RegExp]> = [
    ['an unknown context', machine(), { DOCKER_CONTEXT: 'gone' }, /could not be read/],
    ['no active context', machine({ active: '' }), {}, /context is unknown/],
    ['an option as context', machine(), { DOCKER_CONTEXT: '--host=x' }, /context is unknown/],
    ['an engine that does not answer', machine({ os: '' }), {}, /did not answer/],
    [
      'a local engine that is not Docker Desktop',
      machine({ os: 'Ubuntu 24.04' }),
      {},
      /not Docker/,
    ],
    ['Windows containers', machine({ type: 'windows' }), {}, /Windows containers/],
    [
      'a computer that only claims to be CI',
      machine({ os: 'x' }),
      { GITHUB_ACTIONS: 'true' },
      /not/,
    ],
  ];
  for (const [name, state, env, expected] of unverified) {
    it(`refuses ${name}`, () => assert.throws(() => verify(state, env), expected));
  }

  it('accepts a GitHub-hosted runner only through its own standard socket', () => {
    const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
    const runner = (socket: string) =>
      machine({ active: 'default', contexts: { default: socket }, os: 'Ubuntu 24.04' });
    assert.equal(verify(runner('unix:///var/run/docker.sock'), env, 'linux'), 'default');
    assert.throws(() => verify(runner('unix:///tmp/tunnel.sock'), env, 'linux'), /not Docker/);
    assert.throws(
      () => verify(runner('unix:///var/run/docker.sock'), { GITHUB_ACTIONS: 'true' }, 'linux'),
      /not Docker Desktop/,
    );
  });

  it('removes every setting that could still redirect the checked command', () => {
    const env = childEnv(good, ROOT, {
      DOCKER_HOST: 'x',
      Docker_Context: 'x',
      DOCKER_TLS_VERIFY: 'x',
      BUILDX_BUILDER: 'x',
      BUILDKIT_HOST: 'x',
      DOCKER_CONFIG: 'kept',
    });
    assert.ok(!Object.values(env).includes('x'));
    assert.equal(env.DOCKER_CONFIG, 'kept');
  });

  // Runs the real commands with stand-ins for the programs they start, so it works on any system
  for (const platform of ['win32', 'linux'] as const) {
    it(`runs every command only after the check: ${platform}`, () => {
      const root = folder({ '.env.test': filled });
      const local = platform === 'win32' ? PIPE : 'unix:///var/run/docker.sock';
      const contexts = { local, remote: 'ssh://deploy@prod.example.com' };
      const start = (command: string, active: string, env: NodeJS.ProcessEnv) => {
        const started: Array<{ line: string; env: NodeJS.ProcessEnv }> = [];
        const host: Host = {
          root,
          env,
          platform,
          docker: cli(machine({ active, contexts })),
          run: (program, args, childSettings) => {
            started.push({ line: [program, ...args].join(' '), env: childSettings });
            return 0;
          },
        };
        return { started, go: () => main(command, host) };
      };

      for (const command of ['up', 'ps', 'logs', 'prepare', 'test-db', 'down', 'reset']) {
        for (const [active, env] of [
          ['remote', {}],
          ['local', { DOCKER_CONTEXT: 'remote' }],
          ['local', { DOCKER_HOST: 'ssh://deploy@prod.example.com' }],
        ] as const) {
          const { started, go } = start(command, active, env);
          assert.throws(go, /REFUSED/, command);
          assert.deepEqual(started, [], command);
        }
        const { started, go } = start(command, 'local', {
          COMPOSE_PROJECT_NAME: 'worksphere-local',
        });
        go();
        const docker = started.filter((call) => call.line.startsWith('docker '));
        assert.ok(docker.length > 0, command);
        for (const call of docker) {
          assert.match(call.line, /^docker --context local compose -p worksphere-integration /);
          assert.equal(call.env.COMPOSE_PROJECT_NAME, undefined);
        }
      }

      const down = start('down', 'local', {});
      down.go();
      assert.doesNotMatch(down.started[0]!.line, /--volumes/);
      const reset = start('reset', 'local', {});
      reset.go();
      assert.match(reset.started[0]!.line, / down --volumes$/);
    });
  }
});

describe('Windows endpoints', () => {
  const accepted = {
    'the standard Docker Desktop Linux engine': 'npipe:////./pipe/dockerDesktopLinuxEngine',
    'the standard local Docker engine': 'npipe:////./pipe/docker_engine',
  };
  for (const [name, endpoint] of Object.entries(accepted)) {
    it(`accepts ${name}: ${endpoint}`, () => assert.ok(isLocalEndpoint(endpoint, 'win32')));
  }

  const rejected = {
    'a remote pipe': 'npipe:////prod-server/pipe/docker_engine',
    'a remote pipe by address': 'npipe:////10.0.0.5/pipe/docker_engine',
    'a remote pipe that looks local': 'npipe:////.example.com/pipe/docker_engine',
    'two slashes': 'npipe://./pipe/docker_engine',
    'three slashes': 'npipe:///./pipe/docker_engine',
    'five slashes': 'npipe://///./pipe/docker_engine',
    backslashes: 'npipe:\\\\.\\pipe\\docker_engine',
    'no pipe name': 'npipe:////./pipe/',
    'no pipe folder': 'npipe:////./docker_engine',
    'a path after the name': 'npipe:////./pipe/docker_engine/../../server',
    'text before it': ' npipe:////./pipe/docker_engine',
    'a second line': 'npipe:////./pipe/docker_engine\nssh://server',
    'a query': 'npipe:////./pipe/docker_engine?host=server',
    'another case': 'NPIPE:////./pipe/docker_engine',
    'a Linux socket': 'unix:///var/run/docker.sock',
    nothing: '',
  };
  for (const [name, endpoint] of Object.entries(rejected)) {
    it(`rejects ${name}: ${JSON.stringify(endpoint)}`, () => {
      assert.equal(isLocalEndpoint(endpoint, 'win32'), false);
    });
  }

  it('does not accept a Windows pipe on another system, or a relative socket', () => {
    for (const endpoint of [
      accepted['the standard local Docker engine'],
      'unix://docker.sock',
      'unix:///',
    ]) {
      assert.equal(isLocalEndpoint(endpoint, 'linux'), false);
    }
  });
});
