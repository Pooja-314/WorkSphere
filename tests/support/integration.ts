import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { findRepoRoot, loadTestEnv } from './testEnv.js';

/**
 * Import this file FIRST in every integration test. It loads `.env.test`, checks it, and confirms
 * the server's identity. On any problem the import throws, so no test or hook in the file runs.
 */
const env = loadTestEnv();

const check = spawnSync(
  process.execPath,
  [path.join(findRepoRoot(), 'tests', 'support', 'verify-server.mjs')],
  { env: process.env, encoding: 'utf8', timeout: 15_000 },
);
if (check.status !== 0) {
  throw new Error(
    `${check.stderr?.trim() || 'REFUSED: the test server did not answer'}\n` +
      'Start it with "npm run test:infra:up" and "npm run test:infra:prepare".',
  );
}

export interface DatabaseLogin {
  user: string;
  password: string;
}

const login = (prefix: string): DatabaseLogin => ({
  user: env[`${prefix}_USER`]!,
  password: env[`${prefix}_PASSWORD`]!,
});

/** The isolated server. Connection details come from here, never from a literal in a test. */
export const testDatabase = {
  host: env.POSTGRES_HOST!,
  port: Number(env.POSTGRES_PORT),
  name: env.POSTGRES_DB!,
  bootstrap: login('POSTGRES_BOOTSTRAP'),
  admin: login('POSTGRES_ADMIN'),
  app: login('POSTGRES_APP'),
  authenticator: login('POSTGRES_AUTHENTICATOR'),
  auditor: login('POSTGRES_PLATFORM_AUDITOR'),
};

export function testDatabaseUrl(user: DatabaseLogin, database = testDatabase.name): string {
  return (
    `postgresql://${user.user}:${encodeURIComponent(user.password)}` +
    `@${testDatabase.host}:${testDatabase.port}/${database}?schema=public`
  );
}

/** These suites run bash and pg_dump. On Windows, `bash` would be WSL with its own network. */
export function requireLinuxTools(): void {
  if (process.platform === 'win32') {
    throw new Error(
      'REFUSED: this suite needs Linux tools. Run it in Docker with "npm run test:integration:db".',
    );
  }
}
