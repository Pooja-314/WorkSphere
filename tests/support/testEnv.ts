import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

/**
 * Loads and checks `.env.test`, the only source of settings for integration tests.
 *
 * The root `.env` is never read and never used as a fallback. Everything here runs before a
 * connection is opened, so a wrong setting stops the tests before they can touch any service.
 */
export type RawEnv = Record<string, string>;

export const TEST_ENV_FILE = '.env.test';
export const REDIS_TEST_USER = 'worksphere_test';

/** Test databases only. The development database is called `worksphere` and never matches. */
export const TEST_DATABASE_NAME = /^worksphere_test(_[a-z0-9]+)*$/;

/** Ports of the development stack and common local servers. Tests must never use them. */
export const RESERVED_PORTS = new Set([
  80, 443, 1025, 3000, 4000, 5432, 6379, 8000, 8025, 9000, 9001,
]);

/** Docker publishes the test services on the loopback address only. */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Settings that decide where tests connect. They are removed from the process first, so a value
 * left over in the terminal can neither redirect a test nor hide a missing line in `.env.test`.
 */
const MANAGED_SETTINGS =
  /^(WORKSPHERE_|DATABASE_|POSTGRES_|PG|REDIS_|BULLMQ_|STORAGE_|AWS_|SMTP_|MAILPIT_|EMAIL_|RESEND_|SUPABASE_|JWT_|COOKIE_|CORS_|ANALYTICS_|WEBHOOK_|PAYMENT_|STRIPE_|SEED_|INTERNAL_|DOTENV_|NODE_ENV$)/;

const REQUIRED = [
  'POSTGRES_HOST',
  'POSTGRES_PORT',
  'POSTGRES_DB',
  'POSTGRES_BOOTSTRAP_USER',
  'POSTGRES_BOOTSTRAP_PASSWORD',
  'POSTGRES_ADMIN_USER',
  'POSTGRES_ADMIN_PASSWORD',
  'POSTGRES_APP_USER',
  'POSTGRES_APP_PASSWORD',
  'POSTGRES_AUTHENTICATOR_USER',
  'POSTGRES_AUTHENTICATOR_PASSWORD',
  'POSTGRES_PLATFORM_AUDITOR_USER',
  'POSTGRES_PLATFORM_AUDITOR_PASSWORD',
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'DATABASE_AUTH_URL',
  'DATABASE_PLATFORM_AUDIT_URL',
  'REDIS_PORT',
  'REDIS_PASSWORD',
  'REDIS_URL',
  'SMTP_HOST',
  'SMTP_PORT',
  'MAILPIT_UI_PORT',
  'STORAGE_PORT',
  'STORAGE_CONSOLE_PORT',
  'STORAGE_ENDPOINT',
  'STORAGE_ACCESS_KEY',
  'STORAGE_SECRET_KEY',
  'ANALYTICS_SERVICE_URL',
  'EMAIL_PROVIDER',
  'JWT_ACCESS_SECRET',
  'COOKIE_SECRET',
  'CORS_ORIGINS',
  'WEBHOOK_ENCRYPTION_KEYS',
  'SEED_DEFAULT_PASSWORD',
] as const;

const PORTS = [
  'POSTGRES_PORT',
  'REDIS_PORT',
  'SMTP_PORT',
  'MAILPIT_UI_PORT',
  'STORAGE_PORT',
  'STORAGE_CONSOLE_PORT',
] as const;

/** Role names are fixed: the SQL migrations refer to them. */
const DATABASE_ROLES = [
  ['DATABASE_URL', 'POSTGRES_APP', 'worksphere_app'],
  ['DATABASE_MIGRATION_URL', 'POSTGRES_ADMIN', 'worksphere_admin'],
  ['DATABASE_AUTH_URL', 'POSTGRES_AUTHENTICATOR', 'worksphere_authenticator'],
  ['DATABASE_PLATFORM_AUDIT_URL', 'POSTGRES_PLATFORM_AUDITOR', 'worksphere_platform_auditor'],
] as const;

export function findRepoRoot(start = process.cwd()): string {
  let dir = path.resolve(start);
  while (!fs.existsSync(path.join(dir, 'jest.db.config.mjs'))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('REFUSED: run integration tests from inside the WorkSphere repository.');
    }
    dir = parent;
  }
  return dir;
}

/** Returns every problem at once. Messages name settings but never contain their secret values. */
export function findTestEnvProblems(env: RawEnv): string[] {
  const problems: string[] = [];
  const say = (problem: string) => problems.push(problem);

  if (env.WORKSPHERE_ENV !== 'integration-test') {
    say('WORKSPHERE_ENV must be integration-test');
  }
  if (env.NODE_ENV !== 'test') say('NODE_ENV must be test');
  for (const key of REQUIRED) {
    if (!env[key]) say(`${key} is missing`);
  }
  for (const [key, value] of Object.entries(env)) {
    if (/replace_with/i.test(value)) say(`${key} still holds a placeholder`);
  }
  if (problems.length > 0) return problems; // The checks below need complete values

  for (const key of PORTS) {
    const port = Number(env[key]);
    if (!/^\d+$/.test(env[key]!) || port < 1024 || port > 65535) {
      say(`${key} must be a port between 1024 and 65535`);
    } else if (RESERVED_PORTS.has(port)) {
      say(`${key} must not be ${port}, which belongs to the development stack`);
    }
  }
  if (new Set(PORTS.map((key) => Number(env[key]))).size !== PORTS.length) {
    say('every test service needs its own port');
  }
  if (!LOCAL_HOSTS.has(env.POSTGRES_HOST!)) say('POSTGRES_HOST must be 127.0.0.1 or localhost');
  if (!LOCAL_HOSTS.has(env.SMTP_HOST!)) say('SMTP_HOST must be 127.0.0.1 or localhost');
  if (!TEST_DATABASE_NAME.test(env.POSTGRES_DB!)) {
    say('POSTGRES_DB must be worksphere_test or start with worksphere_test_');
  }
  if (env.POSTGRES_BOOTSTRAP_USER !== 'worksphere_bootstrap') {
    say('POSTGRES_BOOTSTRAP_USER must be worksphere_bootstrap');
  }

  const parse = (key: string): URL | null => {
    try {
      return new URL(env[key]!);
    } catch {
      say(`${key} is not a valid URL`);
      return null;
    }
  };

  for (const [key, prefix, role] of DATABASE_ROLES) {
    if (env[`${prefix}_USER`] !== role) say(`${prefix}_USER must be ${role}`);
    const url = parse(key);
    if (!url) continue;
    if (!/^postgres(ql)?:$/.test(url.protocol)) say(`${key} must be a PostgreSQL URL`);
    if (url.hostname !== env.POSTGRES_HOST) say(`${key} must use the host in POSTGRES_HOST`);
    if (url.port !== env.POSTGRES_PORT) say(`${key} must use the port in POSTGRES_PORT`);
    if (url.pathname !== `/${env.POSTGRES_DB}`) say(`${key} must use the database in POSTGRES_DB`);
    if (decodeURIComponent(url.username) !== role) say(`${key} must sign in as ${role}`);
    if (decodeURIComponent(url.password) !== env[`${prefix}_PASSWORD`]) {
      say(`${key} must use the password in ${prefix}_PASSWORD`);
    }
    // The driver lets ?host= and ?port= override the address that was just checked
    for (const name of url.searchParams.keys()) {
      if (name !== 'schema') say(`${key} must not contain the option ${name}`);
    }
  }

  const redis = parse('REDIS_URL');
  if (redis) {
    if (redis.protocol !== 'redis:') say('REDIS_URL must start with redis://');
    if (!LOCAL_HOSTS.has(redis.hostname)) say('REDIS_URL must point to 127.0.0.1 or localhost');
    if (redis.port !== env.REDIS_PORT) say('REDIS_URL must use the port in REDIS_PORT');
    // Another Redis on this port does not know the user and refuses the connection
    if (
      redis.username !== REDIS_TEST_USER ||
      decodeURIComponent(redis.password) !== env.REDIS_PASSWORD
    ) {
      say(`REDIS_URL must sign in as ${REDIS_TEST_USER} with REDIS_PASSWORD`);
    }
  }

  const storage = parse('STORAGE_ENDPOINT');
  if (storage) {
    if (!LOCAL_HOSTS.has(storage.hostname)) {
      say('STORAGE_ENDPOINT must point to 127.0.0.1 or localhost');
    }
    if (storage.port !== env.STORAGE_PORT) {
      say('STORAGE_ENDPOINT must use the port in STORAGE_PORT');
    }
  }

  const analytics = parse('ANALYTICS_SERVICE_URL');
  if (analytics) {
    if (!LOCAL_HOSTS.has(analytics.hostname) || RESERVED_PORTS.has(Number(analytics.port || 80))) {
      say('ANALYTICS_SERVICE_URL must be local and not use a development port');
    }
  }

  if (env.EMAIL_PROVIDER !== 'smtp' && env.EMAIL_PROVIDER !== 'memory') {
    say('EMAIL_PROVIDER must be smtp or memory, so that no real email can be sent');
  }
  for (const key of ['RESEND_API_KEY', 'STRIPE_SECRET_KEY', 'SMTP_USER', 'SMTP_PASS']) {
    if (env[key]) say(`${key} must be empty: tests use no real provider`);
  }
  return problems;
}

/** Reads and checks the file without changing the current process. */
export function readTestEnv(root = findRepoRoot()): RawEnv {
  const file = path.join(root, TEST_ENV_FILE);
  if (!fs.existsSync(file)) {
    throw new Error(
      `REFUSED: ${TEST_ENV_FILE} does not exist. Create it with "npm run test:env:create". ` +
        'The root .env is never used for integration tests.',
    );
  }
  const env = dotenv.parse(fs.readFileSync(file));
  const problems = findTestEnvProblems(env);
  if (problems.length > 0) {
    throw new Error(
      `REFUSED: ${TEST_ENV_FILE} is not safe to test with:\n  - ${problems.join('\n  - ')}`,
    );
  }
  return env;
}

/** Makes the checked file the only source of connection settings in `target`. */
export function applyTestEnv(
  env: RawEnv,
  target: NodeJS.ProcessEnv = process.env,
  root = findRepoRoot(),
): void {
  for (const key of Object.keys(target)) {
    if (MANAGED_SETTINGS.test(key.toUpperCase())) delete target[key];
  }
  Object.assign(target, env);
  // Any later `import 'dotenv/config'`, for example in server.ts, reads this file as well
  target.DOTENV_CONFIG_PATH = path.join(root, TEST_ENV_FILE);
}

export function loadTestEnv(): RawEnv {
  const root = findRepoRoot();
  const env = readTestEnv(root);
  applyTestEnv(env, process.env, root);
  return env;
}
