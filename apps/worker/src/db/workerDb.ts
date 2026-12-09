import pg, { type Pool, type PoolClient } from 'pg';

export class WorkerDbClient {
  private readonly pool: Pool;

  constructor(databaseUrl: string, maxConnections = 10) {
    this.pool = new pg.Pool({
      connectionString: databaseUrl,
      max: maxConnections,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  /**
   * Calls the audited SECURITY DEFINER discovery function owned by
   * `worksphere_auth_definer` to retrieve ONLY distinct organization UUIDs
   * that currently have PENDING or retryable FAILED outbox events.
   */
  public async listPendingOutboxOrgIds(limit: number, maxAttempts: number): Promise<string[]> {
    const result = await this.pool.query<{ organization_id: string }>(
      `SELECT organization_id FROM private.outbox_list_pending_org_ids($1, $2)`,
      [limit, maxAttempts],
    );
    return result.rows.map((r) => r.organization_id);
  }

  /**
   * Calls the audited SECURITY DEFINER discovery function owned by
   * `worksphere_auth_definer` to retrieve ONLY distinct organization UUIDs
   * that currently have overdue non-DONE tasks.
   */
  public async listOverdueTaskOrgIds(limit: number): Promise<string[]> {
    const result = await this.pool.query<{ organization_id: string }>(
      `SELECT organization_id FROM private.tasks_list_overdue_org_ids($1)`,
      [limit],
    );
    return result.rows.map((r) => r.organization_id);
  }

  /**
   * Executes a callback inside a PostgreSQL transaction with transaction-local
   * `app.current_org_id` set via `set_config(..., true)` so FORCE RLS isolates
   * every read and write strictly to the target tenant.
   */
  public async withTenantTx<T>(
    organizationId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [organizationId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        rollbackFailed = true;
      }
      throw error;
    } finally {
      client.release(rollbackFailed);
    }
  }

  public async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
