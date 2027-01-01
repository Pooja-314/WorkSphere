/**
 * Confirms that the PostgreSQL server in the environment really is the integration-test server.
 * Matching settings are not enough: any other server could be listening on the same port.
 * Runs as its own process so that a test file can wait for the answer before it does anything.
 */
import pg from 'pg';

const {
  POSTGRES_HOST,
  POSTGRES_PORT,
  POSTGRES_DB,
  POSTGRES_BOOTSTRAP_USER,
  POSTGRES_BOOTSTRAP_PASSWORD,
} = process.env;
const where = `${POSTGRES_HOST}:${POSTGRES_PORT}/${POSTGRES_DB}`;

const client = new pg.Client({
  host: POSTGRES_HOST,
  port: Number(POSTGRES_PORT),
  database: POSTGRES_DB,
  user: POSTGRES_BOOTSTRAP_USER,
  password: POSTGRES_BOOTSTRAP_PASSWORD,
  connectionTimeoutMillis: 5000,
});
try {
  await client.connect();
  const { rows } = await client.query(
    `SELECT current_setting('worksphere.environment', true) AS marker, current_database() AS name`,
  );
  if (rows[0].marker !== 'integration-test' || rows[0].name !== POSTGRES_DB) {
    throw new Error('it is not marked as a WorkSphere integration-test database');
  }
} catch (error) {
  process.stderr.write(`REFUSED: ${where} cannot be used for tests: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
