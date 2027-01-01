import {
  requireLinuxTools,
  testDatabase,
  testDatabaseUrl,
  type DatabaseLogin,
} from '../support/integration.js';
import { assertDisposable, disposablePrefix } from '../support/disposableDatabase.js';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { SEED_IDS } from '../../prisma/seed-constants.js';

requireLinuxTools();

/**
 * Reads the integration-test database once, to make a backup. Everything it writes to, restores
 * into or drops is a uniquely named database that this file created on the same test server.
 */
const ROOT = process.cwd();
const DEPLOY = path.join(ROOT, 'infra', 'deploy');
const PREFIX = disposablePrefix('restore');
const SOURCE = testDatabase.name;

describe('Database backup and restore', () => {
  const { bootstrap, admin, app, authenticator, auditor } = testDatabase;
  type Login = DatabaseLogin;

  let dir: string;
  let archive: string; // One good backup of the integration-test database, shared by the restore tests
  let sequence = 0;
  const databases: string[] = [];

  const newDatabase = () => {
    const name = `${PREFIX}_${(sequence += 1)}`;
    databases.push(name);
    return name;
  };
  const env = (login: Login, extra: Record<string, string> = {}) => ({
    ...process.env,
    PGHOST: testDatabase.host,
    PGPORT: String(testDatabase.port),
    PGDATABASE: SOURCE,
    PGUSER: login.user,
    PGPASSWORD: login.password,
    ...extra,
  });
  const run = (script: string, args: string[], login: Login, extra?: Record<string, string>) => {
    const result = spawnSync('bash', [path.join(DEPLOY, script), ...args], {
      env: env(login, extra),
      encoding: 'utf8',
    });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const backup = (login: Login, backupDir: string, extra: Record<string, string> = {}) =>
    run('backup-db.sh', [], login, { BACKUP_DIR: backupDir, ...extra });
  const restore = (file: string, target: string) =>
    run('restore-db.sh', [file, assertDisposable(target)], bootstrap);

  async function query<T extends object>(
    database: string,
    login: Login,
    sql: string,
    orgId?: string,
  ): Promise<T[]> {
    // The source is only ever read. Any other database must be one that this file created.
    const readOnly = database === SOURCE;
    if (!readOnly && database !== 'postgres') assertDisposable(database);
    const client = new Client({
      host: testDatabase.host,
      port: testDatabase.port,
      database,
      ...login,
      ...(readOnly && { options: '-c default_transaction_read_only=on' }),
    });
    await client.connect();
    try {
      if (orgId) {
        await client.query(`SELECT set_config('app.current_org_id', $1, false)`, [orgId]);
      }
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.end();
    }
  }
  const exists = async (database: string) =>
    (await query('postgres', bootstrap, `SELECT 1 FROM pg_database WHERE datname = '${database}'`))
      .length === 1;

  /** Puts a stand-in pg_dump first on the PATH. */
  const fakePgDump = (body: string) => {
    const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
    fs.writeFileSync(path.join(bin, 'pg_dump'), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    return { PATH: `${bin}:${process.env.PATH}` };
  };
  const emptyDir = () => fs.mkdtempSync(path.join(dir, 'backups-'));
  const copyArchive = () => {
    const target = path.join(emptyDir(), path.basename(archive));
    for (const suffix of ['', '.sha256', '.security']) {
      fs.copyFileSync(archive + suffix, target + suffix);
    }
    return target;
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-backup-test-'));
    const backupDir = emptyDir();
    const { code, output } = backup(bootstrap, backupDir);
    expect({ code, output }).toMatchObject({ code: 0 });
    archive = path.join(
      backupDir,
      fs.readdirSync(backupDir).find((file) => file.endsWith('.dump'))!,
    );
  }, 60_000);

  afterAll(async () => {
    for (const name of databases) {
      await query(
        'postgres',
        bootstrap,
        `DROP DATABASE IF EXISTS "${assertDisposable(name)}" WITH (FORCE)`,
      );
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('backup', () => {
    it('creates an archive, its permission rules and a checksum of both', () => {
      const files = fs.readdirSync(path.dirname(archive)).sort();
      const name = path.basename(archive);
      expect(files).toEqual([name, `${name}.security`, `${name}.sha256`]);
      for (const line of fs.readFileSync(`${archive}.sha256`, 'utf8').trim().split('\n')) {
        const [hash, file] = line.split(/\s+/);
        const content = fs.readFileSync(path.join(path.dirname(archive), file!));
        expect(crypto.createHash('sha256').update(content).digest('hex')).toBe(hash);
      }
    });

    it('fails without leaving a file when the role may not read every row', () => {
      const backupDir = emptyDir();
      const { code, output } = backup(admin, backupDir);
      expect(code).not.toBe(0);
      expect(output).toContain('BACKUP FAILED');
      expect(output).toContain('row-level security');
      expect(fs.readdirSync(backupDir)).toEqual([]);
    });

    it('fails without leaving a file when it cannot sign in', () => {
      const backupDir = emptyDir();
      const { code, output } = backup({ ...bootstrap, user: 'nobody_here' }, backupDir);
      expect(code).not.toBe(0);
      expect(output).toContain('BACKUP FAILED');
      expect(fs.readdirSync(backupDir)).toEqual([]);
    });

    it('fails when pg_dump stops half way, and keeps the previous backup', () => {
      const backupDir = path.dirname(copyArchive());
      const before = fs.readdirSync(backupDir).sort();
      const { code, output } = backup(bootstrap, backupDir, {
        BACKUP_RETENTION_DAYS: '1',
        ...fakePgDump(
          'for a; do case $a in --file=*) echo partial > "${a#--file=}";; esac; done; exit 1',
        ),
      });
      expect(code).not.toBe(0);
      expect(output).toContain('BACKUP FAILED');
      expect(output).not.toContain('Backup verified');
      expect(fs.readdirSync(backupDir).sort()).toEqual(before);
    });

    it('rejects a cut-off archive even when pg_dump reports success', () => {
      const backupDir = emptyDir();
      const { code, output } = backup(
        bootstrap,
        backupDir,
        fakePgDump(
          `for a; do case $a in --file=*) head -c $(( $(wc -c < '${archive}') * 9 / 10 )) '${archive}' > "\${a#--file=}";; esac; done`,
        ),
      );
      expect(code).not.toBe(0);
      expect(output).toContain('damaged or incomplete');
      expect(fs.readdirSync(backupDir)).toEqual([]);
    });

    it.each(['SIGTERM', 'SIGINT', 'SIGKILL'] as const)(
      'never shows a finished backup after %s',
      async (signal) => {
        const backupDir = emptyDir();
        const child = spawn('bash', [path.join(DEPLOY, 'backup-db.sh')], {
          env: env(bootstrap, {
            BACKUP_DIR: backupDir,
            ...fakePgDump(
              'for a; do case $a in --file=*) echo partial > "${a#--file=}";; esac; done; echo started; exec sleep 5',
            ),
          }),
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        await new Promise<void>((resolve) => {
          child.stdout.on('data', (data) => String(data).includes('started') && resolve());
        });
        const ended = new Promise<number | null>((resolve) => child.on('exit', resolve));
        child.kill(signal);
        expect(await ended).not.toBe(0);
        // SIGKILL cannot be cleaned up after, but what it leaves is hidden and not called .dump
        const left = fs.readdirSync(backupDir);
        expect(left.filter((file) => !file.startsWith('.incomplete-'))).toEqual([]);
        if (signal !== 'SIGKILL') expect(left).toEqual([]);
      },
      15_000,
    );
  });

  describe('restore', () => {
    let restored: string;

    beforeAll(() => {
      restored = newDatabase();
      const { code, output } = restore(archive, restored);
      expect({ code, output }).toMatchObject({ code: 0 });
      expect(output).toContain('Restore verified');
    }, 60_000);

    it('keeps every owner, grant and policy, and all rows', async () => {
      const rules = (database: string) =>
        spawnSync(
          'psql',
          ['-XtA', '-d', database, '-f', path.join(DEPLOY, 'security-manifest.sql')],
          {
            env: env(bootstrap),
            encoding: 'utf8',
          },
        ).stdout;
      expect(rules(restored).split('\n').length).toBeGreaterThan(400);
      expect(rules(restored)).toBe(rules(SOURCE));

      const count = `SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM memberships) AS memberships,
                            (SELECT count(*) FROM audit_logs) AS audits`;
      expect(await query(restored, bootstrap, count)).toEqual(
        await query(SOURCE, bootstrap, count),
      );
    });

    it.each([
      'DELETE FROM public.audit_logs',
      `UPDATE public.audit_logs SET action = 'x'`,
      'TRUNCATE public.audit_logs',
      'DELETE FROM public.platform_audit_logs',
      'UPDATE public.users SET is_platform_admin = true',
      'SELECT token_hash FROM public.invitations',
      'ALTER TABLE public.audit_logs NO FORCE ROW LEVEL SECURITY',
    ])('refuses the application user: %s', async (sql) => {
      await expect(query(restored, app, sql, SEED_IDS.orgs.alpha)).rejects.toThrow(
        /permission denied|must be owner/,
      );
    });

    it('lets the application user work inside one organization only', async () => {
      const sql = 'SELECT DISTINCT organization_id FROM public.tasks';
      expect(await query(restored, app, sql, SEED_IDS.orgs.alpha)).toEqual([
        { organization_id: SEED_IDS.orgs.alpha },
      ]);
      expect(await query(restored, app, sql)).toEqual([]);
    });

    it('lets people sign in', async () => {
      const rows = await query(
        restored,
        authenticator,
        `SELECT * FROM private.auth_find_user_by_email('owner.alpha@worksphere.local')`,
      );
      const source = await query(
        SOURCE,
        authenticator,
        `SELECT * FROM private.auth_find_user_by_email('owner.alpha@worksphere.local')`,
      );
      expect(rows).toEqual(source);
      expect(rows).toHaveLength(1);
      await expect(query(restored, authenticator, 'SELECT * FROM public.users')).rejects.toThrow(
        /permission denied/,
      );
    });

    it('never overwrites an existing database', async () => {
      const { code, output } = restore(archive, restored);
      expect(code).not.toBe(0);
      expect(output).toContain('already exists');
      expect(await exists(restored)).toBe(true);
    });

    it('refuses a changed archive', async () => {
      const file = copyArchive();
      fs.appendFileSync(file, 'x');
      const target = newDatabase();
      const { code, output } = restore(file, target);
      expect(code).not.toBe(0);
      expect(output).toContain('checksum mismatch');
      expect(await exists(target)).toBe(false);
    });

    it('refuses an archive without permission rules', async () => {
      const file = copyArchive();
      fs.rmSync(`${file}.security`);
      expect(restore(file, newDatabase()).output).toContain('hold no permission rules');
    });

    it('removes the new database when a permission got lost', async () => {
      const file = copyArchive();
      const rules = `${file}.security`;
      fs.appendFileSync(rules, 'grant|relation|public.tasks|worksphere_app|MADE_UP\n');
      const sums = [file, rules].map(
        (name) =>
          `${crypto.createHash('sha256').update(fs.readFileSync(name)).digest('hex')}  ${path.basename(name)}\n`,
      );
      fs.writeFileSync(`${file}.sha256`, sums.join(''));
      const target = newDatabase();
      const { code, output } = restore(file, target);
      expect(code).not.toBe(0);
      expect(output).toContain('missing:  grant|relation|public.tasks|worksphere_app|MADE_UP');
      expect(await exists(target)).toBe(false);
    });

    it('rejects a source in which the application user could already delete audit logs', async () => {
      const source = newDatabase();
      expect(restore(archive, source).code).toBe(0);
      await query(source, bootstrap, 'GRANT DELETE ON public.audit_logs TO worksphere_app');
      const backupDir = emptyDir();
      expect(backup(bootstrap, backupDir, { PGDATABASE: source }).code).toBe(0);
      const file = fs.readdirSync(backupDir).find((name) => name.endsWith('.dump'))!;
      const target = newDatabase();
      const { code, output } = restore(path.join(backupDir, file), target);
      expect(code).not.toBe(0);
      expect(output).toContain('worksphere_app can DELETE audit_logs');
      expect(await exists(target)).toBe(false);
    }, 60_000);

    it('passes the scheduled verification and leaves no database behind', async () => {
      const { code, output } = run('restore-verify-db.sh', [archive], bootstrap);
      expect({ code, output }).toMatchObject({ code: 0 });
      expect(output).toContain('Restore verification PASSED');
      expect(
        await query(
          'postgres',
          bootstrap,
          `SELECT datname FROM pg_database WHERE datname LIKE 'worksphere_restore_verify_%'`,
        ),
      ).toEqual([]);
    }, 60_000);
  });

  describe('Prisma migration history', () => {
    const migration = path.join(
      ROOT,
      'prisma/migrations/202612250002_protect_migration_history/migration.sql',
    );
    const protect = (database: string) =>
      query(database, admin, fs.readFileSync(migration, 'utf8'));
    const assertSecurity = (database: string) =>
      spawnSync('psql', ['-X', '-d', database, '-f', path.join(DEPLOY, 'assert-security.sql')], {
        env: env(bootstrap),
        encoding: 'utf8',
      });
    const releaseCheck = (database: string) =>
      spawnSync(process.execPath, [path.join(DEPLOY, 'check-migrations.mjs'), 'after'], {
        env: {
          ...process.env,
          DATABASE_MIGRATION_URL: testDatabaseUrl(admin, database),
        },
        encoding: 'utf8',
      });
    const changes = [
      `INSERT INTO public._prisma_migrations (id, checksum, migration_name) VALUES ('x', 'x', 'x')`,
      `UPDATE public._prisma_migrations SET checksum = 'x'`,
      'DELETE FROM public._prisma_migrations',
      'TRUNCATE public._prisma_migrations',
    ];

    let database: string;
    beforeAll(async () => {
      database = newDatabase();
      expect(restore(archive, database).code).toBe(0);
      await query(database, bootstrap, 'DROP TABLE IF EXISTS public._prisma_migrations');
      // Created by the same role and with the same statement as Prisma, so the same default grants apply
      await query(
        database,
        admin,
        `CREATE TABLE public._prisma_migrations (
           id VARCHAR(36) PRIMARY KEY NOT NULL, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ,
           migration_name VARCHAR(255) NOT NULL, logs TEXT, rolled_back_at TIMESTAMPTZ,
           started_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_steps_count INTEGER NOT NULL DEFAULT 0)`,
      );
      const folder = path.join(ROOT, 'prisma/migrations');
      for (const name of fs.readdirSync(folder).filter((entry) => /^\d/.test(entry))) {
        const checksum = crypto
          .createHash('sha256')
          .update(fs.readFileSync(path.join(folder, name, 'migration.sql')))
          .digest('hex');
        await query(
          database,
          admin,
          `INSERT INTO public._prisma_migrations (id, checksum, migration_name, finished_at)
           VALUES (gen_random_uuid(), '${checksum}', '${name}', now())`,
        );
      }
    }, 60_000);

    it('starts out writable by the application, which the security check reports', async () => {
      for (const right of ['INSERT', 'UPDATE', 'DELETE']) {
        const [row] = await query<{ ok: boolean }>(
          database,
          bootstrap,
          `SELECT has_table_privilege('worksphere_app', 'public._prisma_migrations', '${right}') AS ok`,
        );
        expect(row!.ok).toBe(true);
      }
      const result = assertSecurity(database);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('worksphere_app has DELETE on _prisma_migrations');
    });

    describe('after the migration', () => {
      beforeAll(() => protect(database));

      it.each([...changes, 'SELECT * FROM public._prisma_migrations'])(
        'refuses every runtime role: %s',
        async (sql) => {
          for (const login of [app, authenticator, auditor]) {
            await expect(query(database, login, sql)).rejects.toThrow(/permission denied/);
          }
        },
      );

      it('refuses attempts by the application to get the rights back', async () => {
        for (const sql of [
          'GRANT ALL ON public._prisma_migrations TO worksphere_app',
          'ALTER TABLE public._prisma_migrations OWNER TO worksphere_app',
          'DROP TABLE public._prisma_migrations',
          'SET ROLE worksphere_admin',
        ]) {
          await expect(query(database, app, sql)).rejects.toThrow(
            /permission denied|must be owner/,
          );
        }
      });

      it('leaves worksphere_admin as the only role with rights on it', async () => {
        const rows = await query(
          database,
          bootstrap,
          `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner, a.grantee::regrole::text AS grantee
           FROM pg_class c, aclexplode(c.relacl) a
           WHERE c.oid = 'public._prisma_migrations'::regclass`,
        );
        expect(rows).toEqual([{ owner: 'worksphere_admin', grantee: 'worksphere_admin' }]);
      });

      it('keeps the statements that prisma migrate deploy uses working', async () => {
        await query(
          database,
          admin,
          `BEGIN;
           INSERT INTO public._prisma_migrations (id, checksum, migration_name) VALUES ('next', 'x', 'next');
           UPDATE public._prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE id = 'next';
           ROLLBACK`,
        );
      });

      it('still passes the release checks, and can run again', async () => {
        await protect(database);
        const check = releaseCheck(database);
        expect(check.stdout + check.stderr).toContain('Migrations OK');
        expect(check.status).toBe(0);
        const security = assertSecurity(database);
        expect({ code: security.status, error: security.stderr }).toEqual({ code: 0, error: '' });
      });

      it('leaves the default grants for new application tables alone', async () => {
        await query(database, admin, 'CREATE TABLE public.later (id int)');
        expect(await query(database, app, 'SELECT * FROM public.later')).toEqual([]);
        await query(database, admin, 'DROP TABLE public.later');
      });

      it('survives a backup and restore', async () => {
        const backupDir = emptyDir();
        expect(backup(bootstrap, backupDir, { PGDATABASE: database }).code).toBe(0);
        const file = fs.readdirSync(backupDir).find((name) => name.endsWith('.dump'))!;
        const target = newDatabase();
        expect(restore(path.join(backupDir, file), target).code).toBe(0);
        for (const sql of changes) {
          await expect(query(target, app, sql)).rejects.toThrow(/permission denied/);
        }
        expect(releaseCheck(target).status).toBe(0);
      }, 60_000);
    });

    it('does nothing where Prisma has not created the table', async () => {
      const empty = newDatabase();
      expect(restore(archive, empty).code).toBe(0);
      await query(empty, bootstrap, 'DROP TABLE IF EXISTS public._prisma_migrations');
      await protect(empty);
    }, 60_000);
  });

  describe('migration 0007 on existing data', () => {
    it('keeps webhooks with one certain author and pauses the rest', async () => {
      const database = newDatabase();
      expect(restore(archive, database).code).toBe(0);
      const { alpha } = SEED_IDS.orgs;
      const { alphaPm, alphaOwner, betaMember } = SEED_IDS.users;
      const [certain, shared, departed, unknown] = [1, 2, 3, 4].map(
        (n) => `aaaaaaaa-0000-4000-8000-00000000000${n}`,
      );
      // Back to the state before the migration, with rows from that time
      await query(
        database,
        bootstrap,
        `ALTER TABLE webhook_endpoints DROP COLUMN authorized_by_id;
         ALTER TABLE workflow_rules DROP COLUMN authorized_by_id;
         INSERT INTO webhook_endpoints
           (id, organization_id, name, url, subscribed_events, secret_ciphertext, secret_prefix, updated_at)
         SELECT id::uuid, '${alpha}', 'old', 'https://hooks.example.com', '{task.created}', 'c', 'p', now()
         FROM unnest(ARRAY['${certain}', '${shared}', '${departed}', '${unknown}']) id;
         INSERT INTO workflow_rules
           (id, organization_id, name, trigger_type, conditions, action_type, action_config, updated_at)
         VALUES ('${certain}', '${alpha}', 'old', 'TASK_CREATED', '{}', 'DISPATCH_WEBHOOK', '{}', now()),
                ('${unknown}', '${alpha}', 'old', 'TASK_CREATED', '{}', 'DISPATCH_WEBHOOK', '{}', now()),
                ('${shared}', '${alpha}', 'old', 'TASK_CREATED', '{}', 'SEND_NOTIFICATION', '{}', now());
         INSERT INTO audit_logs (organization_id, actor_id, action, resource_type, resource_id, correlation_id)
         VALUES ('${alpha}', '${alphaPm}', 'WEBHOOK_ENDPOINT_CREATED', 'webhook_endpoint', '${certain}', 'x'),
                ('${alpha}', '${alphaOwner}', 'WEBHOOK_ENDPOINT_CREATED', 'webhook_endpoint', '${shared}', 'x'),
                ('${alpha}', '${alphaPm}', 'WEBHOOK_ENDPOINT_UPDATED', 'webhook_endpoint', '${shared}', 'x'),
                ('${alpha}', '${betaMember}', 'WEBHOOK_ENDPOINT_CREATED', 'webhook_endpoint', '${departed}', 'x'),
                ('${alpha}', '${alphaPm}', 'WORKFLOW_RULE_CREATED', 'workflow_rule', '${certain}', 'x')`,
      );
      await query(
        database,
        admin,
        fs.readFileSync(
          path.join(
            ROOT,
            'prisma/migrations/202612250001_record_who_authorized_webhooks/migration.sql',
          ),
          'utf8',
        ),
      );

      const rows = (table: string) =>
        query(
          database,
          bootstrap,
          `SELECT id, is_active, authorized_by_id FROM ${table} WHERE name = 'old' ORDER BY id`,
        );
      expect(await rows('webhook_endpoints')).toEqual([
        { id: certain, is_active: true, authorized_by_id: alphaPm },
        { id: shared, is_active: false, authorized_by_id: null },
        { id: departed, is_active: false, authorized_by_id: betaMember },
        { id: unknown, is_active: false, authorized_by_id: null },
      ]);
      expect(await rows('workflow_rules')).toEqual([
        { id: certain, is_active: true, authorized_by_id: alphaPm },
        { id: shared, is_active: true, authorized_by_id: null },
        { id: unknown, is_active: false, authorized_by_id: null },
      ]);
      const [paused] = await query<{ n: number }>(
        database,
        bootstrap,
        `SELECT count(*)::int AS n FROM audit_logs WHERE correlation_id = 'migration-0007'`,
      );
      expect(paused!.n).toBe(4);
      // Row-level security is back in force on every table the migration opened
      const assertions = spawnSync(
        'psql',
        ['-X', '-d', database, '-f', path.join(DEPLOY, 'assert-security.sql')],
        { env: env(bootstrap), encoding: 'utf8' },
      );
      expect(assertions.stderr).toBe('');
      expect(assertions.status).toBe(0);
    }, 60_000);
  });
});
