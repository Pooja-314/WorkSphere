/**
 * Compares the migrations in this release with the ones recorded in the database.
 *
 *   node check-migrations.mjs before   nothing may conflict; new migrations may be waiting
 *   node check-migrations.mjs after    the database must match this release exactly
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const [mode, directory = path.resolve(import.meta.dirname, '../../prisma/migrations')] =
  process.argv.slice(2);

function stop(reason) {
  console.error(`MIGRATION CHECK FAILED: ${reason}`);
  process.exit(1);
}

if (mode !== 'before' && mode !== 'after') stop('first argument must be "before" or "after"');
if (!process.env.DATABASE_MIGRATION_URL) stop('DATABASE_MIGRATION_URL must be set');
if (!fs.existsSync(directory)) stop(`this release has no migrations folder at ${directory}`);

const release = new Map();
for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = path.join(directory, entry.name, 'migration.sql');
  if (!fs.existsSync(file)) stop(`${entry.name} has no migration.sql`);
  release.set(entry.name, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
}
if (release.size === 0) stop('this release contains no migrations');

const url = new URL(process.env.DATABASE_MIGRATION_URL);
url.search = ''; // Prisma's own parameters, such as ?schema=public
const client = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 10_000 });
let recorded = [];
try {
  await client.connect();
  const { rows } = await client.query(
    `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS has_history,
            EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') AS has_tables`,
  );
  if (rows[0].has_history) {
    recorded = (
      await client.query(
        `SELECT migration_name, checksum, finished_at FROM public._prisma_migrations
         WHERE rolled_back_at IS NULL ORDER BY migration_name`,
      )
    ).rows;
  } else if (rows[0].has_tables) {
    stop('the database has tables but no migration history');
  }
} catch (error) {
  stop(`could not read the migration history: ${error.message}`);
} finally {
  await client.end().catch(() => undefined);
}

const names = (rows) => rows.map((row) => row.migration_name).join(', ');
const unfinished = recorded.filter((row) => !row.finished_at);
if (unfinished.length > 0) stop(`these migrations did not finish: ${names(unfinished)}`);
const unknown = recorded.filter((row) => !release.has(row.migration_name));
if (unknown.length > 0) stop(`the database is newer than this release: ${names(unknown)}`);
const changed = recorded.filter((row) => row.checksum !== release.get(row.migration_name));
if (changed.length > 0) stop(`these migrations were edited after they ran: ${names(changed)}`);

const applied = new Set(recorded.map((row) => row.migration_name));
const waiting = [...release.keys()].filter((name) => !applied.has(name));
if (mode === 'after' && waiting.length > 0)
  stop(`these migrations are missing: ${waiting.join(', ')}`);
process.stdout.write(`Migrations OK: ${applied.size} applied, ${waiting.length} waiting.\n`);
