import { requireLinuxTools, testDatabase, testDatabaseUrl } from '../support/integration.js';
import { assertDisposable, disposablePrefix } from '../support/disposableDatabase.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { Client } from 'pg';

requireLinuxTools();

const ROOT = process.cwd();
const DEPLOY = path.join(ROOT, 'infra', 'deploy');
const SHA = 'a'.repeat(40);

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-release-test-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(
  command: string,
  args: string[],
  env: Record<string, string>,
  stdinFile?: string,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { PATH: process.env.PATH!, HOME: dir, ...env },
      stdio: [stdinFile ? fs.openSync(stdinFile, 'r') : 'ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.on('data', (data) => (output += data));
    child.stderr!.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** A folder with stand-in programs that comes first on the PATH. */
function stubs(programs: Record<string, string>): string {
  const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
  for (const [name, body] of Object.entries(programs)) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  return `${bin}:${process.env.PATH}`;
}

describe('CI must have passed for the exact commit', () => {
  let answer: { status: number; body: unknown };
  let requested: string;
  const server = http.createServer((req, res) => {
    requested = req.url!;
    res.statusCode = answer.status;
    res.end(JSON.stringify(answer.body));
  });
  beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)));
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const verify = (body: unknown, status = 200, sha = SHA) => {
    answer = { status, body };
    return run(process.execPath, [path.join(DEPLOY, 'verify-ci.mjs')], {
      GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_TOKEN: 'test',
      RELEASE_SHA: sha,
    });
  };
  const ciRun = (over = {}) => ({
    id: 1,
    run_number: 1,
    head_sha: SHA,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    ...over,
  });

  it('continues after a successful run', async () => {
    expect((await verify({ workflow_runs: [ciRun()] })).code).toBe(0);
    expect(requested).toContain('/repos/o/r/actions/workflows/ci.yml/runs?');
    expect(requested).toContain(`head_sha=${SHA}`);
  });

  it.each([
    ['there is no run', []],
    ['the run failed', [ciRun({ conclusion: 'failure' })]],
    ['the run was cancelled', [ciRun({ conclusion: 'cancelled' })]],
    ['the run is not finished', [ciRun({ status: 'in_progress', conclusion: null })]],
    ['another commit passed', [ciRun({ head_sha: 'b'.repeat(40) })]],
    ['only a pull request run passed', [ciRun({ event: 'pull_request' })]],
    ['a newer run failed', [ciRun(), ciRun({ id: 2, run_number: 2, conclusion: 'failure' })]],
  ])('stops when %s', async (_name, runs) => {
    const { code, output } = await verify({ workflow_runs: runs });
    expect(code).toBe(1);
    expect(output).toContain('RELEASE STOPPED');
  });

  it('stops when GitHub cannot be asked, or the commit is not exact', async () => {
    expect((await verify({}, 500)).code).toBe(1);
    expect((await verify({})).code).toBe(1);
    expect((await verify({ workflow_runs: [ciRun()] }, 200, 'main')).code).toBe(1);
  });
});

describe('the database must fit the release', () => {
  const database = disposablePrefix('release');
  const connect = async (name: string) => {
    const client = new Client({
      host: testDatabase.host,
      port: testDatabase.port,
      database: name,
      ...testDatabase.bootstrap,
    });
    await client.connect();
    return client;
  };
  let db: Client;
  let migrations: string;
  const sum = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
  const addMigration = (name: string) => {
    fs.mkdirSync(path.join(migrations, name));
    fs.writeFileSync(path.join(migrations, name, 'migration.sql'), name);
  };
  const record = (name: string, over: { checksum?: string; finished?: boolean } = {}) =>
    db.query(
      `INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at)
       VALUES (gen_random_uuid(), $1, $2, CASE WHEN $3 THEN now() END)`,
      [over.checksum ?? sum(name), name, over.finished ?? true],
    );
  const check = (mode: string) =>
    run(process.execPath, [path.join(DEPLOY, 'check-migrations.mjs'), mode, migrations], {
      DATABASE_MIGRATION_URL: testDatabaseUrl(testDatabase.admin, database),
    });

  beforeAll(async () => {
    const maintenance = await connect('postgres');
    await maintenance.query(
      `CREATE DATABASE "${assertDisposable(database)}" OWNER worksphere_admin`,
    );
    await maintenance.end();
    db = await connect(database);
  });
  beforeEach(async () => {
    // The columns Prisma creates
    await db.query(`DROP TABLE IF EXISTS _prisma_migrations;
      CREATE TABLE _prisma_migrations (
        id VARCHAR(36) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ,
        migration_name VARCHAR(255) NOT NULL, logs TEXT, rolled_back_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_steps_count INTEGER NOT NULL DEFAULT 0);
      ALTER TABLE _prisma_migrations OWNER TO worksphere_admin`);
    migrations = fs.mkdtempSync(path.join(dir, 'migrations-'));
    addMigration('1_first');
    addMigration('2_second');
  });
  afterAll(async () => {
    await db.end();
    const maintenance = await connect('postgres');
    await maintenance.query(`DROP DATABASE IF EXISTS "${assertDisposable(database)}" WITH (FORCE)`);
    await maintenance.end();
  });

  it('allows waiting migrations before the release, but not after it', async () => {
    await record('1_first');
    expect((await check('before')).code).toBe(0);
    const after = await check('after');
    expect(after.code).toBe(1);
    expect(after.output).toContain('missing: 2_second');
    await record('2_second');
    expect((await check('after')).code).toBe(0);
  });

  it('stops when the database is newer than the release', async () => {
    for (const name of ['1_first', '2_second', '3_from_the_future']) await record(name);
    const { code, output } = await check('before');
    expect(code).toBe(1);
    expect(output).toContain('newer than this release: 3_from_the_future');
  });

  it('stops when a migration did not finish or was edited later', async () => {
    await record('1_first', { finished: false });
    expect((await check('before')).output).toContain('did not finish: 1_first');
    await db.query('DELETE FROM _prisma_migrations');
    await record('1_first', { checksum: sum('something else') });
    expect((await check('before')).output).toContain('edited after they ran: 1_first');
  });

  it('stops when the history or the release files are missing', async () => {
    await db.query('DROP TABLE _prisma_migrations; CREATE TABLE leftover (id int)');
    expect((await check('before')).output).toContain('no migration history');
    await db.query('DROP TABLE leftover');
    fs.rmSync(migrations, { recursive: true });
    expect(await check('before')).toMatchObject({ code: 1 });
  });
});

describe('the script that runs on the server', () => {
  const TAG = `sha-${SHA}`;
  // Records every call; FAIL makes the first call that matches it fail
  const docker = `
line="$*"; echo "$line" >> "$LOG"
if [ -n "\${FAIL:-}" ] && [[ "$line" == *$FAIL* ]]; then exit 1; fi
case "$line" in
  *"tar -cf - infra"*) exec tar -C "$REPO" -cf - infra ;;
  *" ps -q postgres") echo container ;;
  inspect*) echo worksphere_data ;;
  *" exec -T postgres psql"*) grep -oE 'OWNER TO worksphere_auth_definer|Database permissions are wrong' | sort -u | sed 's/^/sql: /' >> "$LOG" ;;
  *) cat > /dev/null ;; # As docker does, takes whatever is on standard input
esac`;

  let home: string;
  let log: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(dir, 'home-'));
    log = path.join(home, 'calls.log');
    for (const file of ['infra/docker/docker-compose.yml', 'infra/deploy/Caddyfile']) {
      fs.mkdirSync(path.join(home, path.dirname(file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(home, file));
    }
    for (const target of ['staging', 'production']) {
      fs.writeFileSync(
        path.join(home, `.env.${target}`),
        [
          'DATABASE_MIGRATION_URL=postgresql://a:b@postgres:5432/ws',
          'POSTGRES_DB=ws',
          'POSTGRES_BOOTSTRAP_USER=worksphere_bootstrap',
          'POSTGRES_BOOTSTRAP_PASSWORD=pw',
          'POSTGRES_ADMIN_USER=worksphere_admin',
        ].join('\n'),
      );
    }
  });

  // Sent on standard input, exactly as over ssh
  const deploy = async (args: string[], env: Record<string, string> = {}) => {
    const result = await run(
      'bash',
      ['-s', '--', ...args],
      {
        PATH: stubs({ docker }),
        LOG: log,
        REPO: ROOT,
        WORKSPHERE_HOME: home,
        WORKSPHERE_BACKUP_DIR: path.join(home, 'backups'),
        ...env,
      },
      path.join(DEPLOY, 'deploy-release.sh'),
    );
    return { ...result, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  };
  const production = ['deploy', 'production', 'ghcr.io/o/worksphere', TAG];
  const ROLLOUT = 'up -d --remove-orphans';

  it('checks, backs up, migrates, checks again and only then starts the new version', async () => {
    const { code, output, calls } = await deploy(production);
    expect({ code, output }).toMatchObject({ code: 0 });
    const order = [
      ' pull',
      `pull ghcr.io/o/worksphere/migrate:${TAG}`,
      'check-migrations.mjs before',
      '/release/backup-db.sh',
      'prisma migrate deploy',
      'sql: OWNER TO worksphere_auth_definer',
      'check-migrations.mjs after',
      'sql: Database permissions are wrong',
      ROLLOUT,
    ].map((step) => calls.indexOf(step));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(calls).not.toMatch(/node_modules|opt\/worksphere\/prisma/);
  });

  it.each([
    'compose --env-file .env.production -f infra/docker/docker-compose.yml pull',
    'pull ghcr.io/o/worksphere/migrate',
    'check-migrations.mjs before',
    'backup-db.sh',
    'prisma migrate deploy',
    'exec -T postgres psql',
    'check-migrations.mjs after',
  ])('leaves the old version running when this fails: %s', async (step) => {
    const { code, output, calls } = await deploy(production, { FAIL: step });
    expect(code).toBe(1);
    expect(output).toContain('DEPLOYMENT STOPPED');
    expect(calls).not.toContain(ROLLOUT);
  });

  it('does not migrate when the backup fails', async () => {
    const { calls } = await deploy(production, { FAIL: 'backup-db.sh' });
    expect(calls).not.toContain('prisma migrate deploy');
  });

  it('says so when the rollout itself failed', async () => {
    expect((await deploy(production, { FAIL: ROLLOUT })).code).toBe(20);
  });

  it('stops when the Compose file on the server is not the one released', async () => {
    fs.appendFileSync(path.join(home, 'infra/docker/docker-compose.yml'), '# edited\n');
    const { code, output, calls } = await deploy(production);
    expect(code).toBe(1);
    expect(output).toContain('differs from the release');
    expect(calls).not.toContain('prisma migrate deploy');
  });

  it('rolls back without touching the database', async () => {
    const { code, calls } = await deploy([
      'rollback',
      'production',
      'ghcr.io/o/worksphere',
      'v1.0.0',
    ]);
    expect(code).toBe(0);
    expect(calls).toContain(ROLLOUT);
    expect(calls).not.toMatch(/migrate|backup/);
  });

  it('refuses a tag that could carry a command', async () => {
    const { code, calls } = await deploy([
      'rollback',
      'production',
      'ghcr.io/o/worksphere',
      'v1;id',
    ]);
    expect(code).toBe(1);
    expect(calls).toBe('');
  });
});

describe('the step that connects to the server', () => {
  const settings = {
    DEPLOY_HOST: 'host.test',
    DEPLOY_USER: 'deploy',
    DEPLOY_SSH_KEY: 'key',
    DEPLOY_KNOWN_HOSTS: 'host.test ssh-ed25519 AAAA',
    BASE_URL: 'https://site.test',
    IMAGE_PREFIX: 'ghcr.io/o/worksphere',
    IMAGE_TAG: `sha-${SHA}`,
    HEALTH_RETRY_DELAY: '0',
  };
  const connect = async (env: Record<string, string>, ssh = 'exit 0', curl = 'exit 0') => {
    const outputFile = path.join(fs.mkdtempSync(path.join(dir, 'out-')), 'github');
    fs.writeFileSync(outputFile, '');
    const log = `${outputFile}.log`;
    fs.writeFileSync(log, '');
    const result = await run(
      'bash',
      [path.join(DEPLOY, 'deploy-over-ssh.sh'), 'deploy', 'production'],
      {
        PATH: stubs({ ssh: `echo "$*" >> "${log}"; ${ssh}`, curl }),
        GITHUB_OUTPUT: outputFile,
        ...env,
      },
    );
    return {
      ...result,
      ssh: fs.readFileSync(log, 'utf8'),
      rolloutStarted: fs.readFileSync(outputFile, 'utf8').includes('rollout_started=true'),
    };
  };

  it('accepts only the recorded server key', async () => {
    const result = await connect(settings);
    expect(result.code).toBe(0);
    expect(result.ssh).toContain('StrictHostKeyChecking=yes');
    expect(result.ssh).toContain('UserKnownHostsFile=');
  });

  it.each(['DEPLOY_HOST', 'DEPLOY_USER', 'DEPLOY_SSH_KEY', 'DEPLOY_KNOWN_HOSTS', 'BASE_URL'])(
    'fails instead of looking successful when %s is missing',
    async (name) => {
      const result = await connect({ ...settings, [name]: '' });
      expect(result.code).toBe(1);
      expect(result.output).toContain(`${name} is not set`);
      expect(result.ssh).toBe('');
    },
  );

  it('changes nothing in a dry run, and says so', async () => {
    const result = await connect({ ...settings, DEPLOY_HOST: '', RELEASE_DRY_RUN: 'true' });
    expect(result).toMatchObject({ code: 0, ssh: '', rolloutStarted: false });
    expect(result.output).toContain('DRY RUN');
  });

  it.each([
    ['stopped before the rollout', 'exit 1', 'exit 0', false],
    ['stopped during the rollout', 'exit 20', 'exit 0', true],
    ['left an unhealthy site', 'exit 0', 'exit 22', true],
  ])('asks for a rollback only when needed: %s', async (_name, ssh, curl, expected) => {
    const result = await connect(settings, ssh, curl);
    expect(result.code).toBe(1);
    expect(result.rolloutStarted).toBe(expected);
  });
});

describe('release workflow', () => {
  interface Job {
    if?: string;
    needs?: string | string[];
    environment?: { name: string };
    permissions?: Record<string, string>;
    strategy?: { matrix: { include: Array<{ service: string }> } };
    steps: Array<{ run?: string; if?: string; env?: Record<string, string>; uses?: string }>;
  }
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  const workflow = load(text) as {
    on: object;
    concurrency: { group: string };
    jobs: Record<string, Job>;
  };
  const { jobs } = workflow;
  const needs = (job: Job) => [job.needs ?? []].flat();
  const ancestors = (name: string): string[] =>
    needs(jobs[name]!).flatMap((parent) => [parent, ...ancestors(parent)]);

  it('runs nothing before the CI check of this exact commit', () => {
    const check = jobs.preflight!.steps.find((step) => step.run?.includes('verify-ci.mjs'))!;
    expect(check.env!.RELEASE_SHA).toBe('${{ github.sha }}');
    expect(check.if).toBe("${{ inputs.rollback_tag == '' }}");
    expect(jobs.preflight!.permissions).toEqual({ contents: 'read', actions: 'read' });
    for (const name of Object.keys(jobs)) {
      if (name === 'preflight') continue;
      expect(ancestors(name)).toContain('preflight');
      // always() would run a job although the check failed
      if (jobs[name]!.if?.includes('always()')) {
        expect(jobs[name]!.if).toContain("needs.preflight.result == 'success'");
      }
    }
    expect(ancestors('deploy-production')).toContain('deploy-staging');
  });

  it('publishes the migrations with the application and deploys the commit it checked', () => {
    const services = jobs['publish-images']!.strategy!.matrix.include.map((item) => item.service);
    expect(services.sort()).toEqual(['analytics', 'api', 'migrate', 'web', 'worker']);
    expect(text).toContain('echo "image_tag=sha-${GITHUB_SHA}"');
  });

  it('rolls back on its own only after the new version had started', () => {
    expect(jobs.rollback!.if).toContain(
      "needs.deploy-production.outputs.rollout_started == 'true'",
    );
  });

  it('runs one release at a time and never trusts an unknown server', () => {
    expect(workflow.concurrency.group).toBe('release');
    expect(text).not.toContain('ssh-keyscan');
  });

  it('puts no expression inside a shell command, where it could carry one', () => {
    for (const job of Object.values(jobs)) {
      for (const step of job.steps) expect(step.run ?? '').not.toContain('${{');
    }
  });

  it('starts only for a version tag or by hand', () => {
    expect(workflow.on).toMatchObject({ push: { tags: ['v*.*.*'] }, workflow_dispatch: {} });
    expect(Object.keys(workflow.on)).toEqual(['push', 'workflow_dispatch']);
  });
});
