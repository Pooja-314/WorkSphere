import { Pool, type PoolClient } from 'pg';

export interface TxSecurityContext {
  userId?: string;
  organizationId?: string;
  invitationTokenHash?: string;
}

export interface TenantTxContext {
  userId: string;
  organizationId: string;
  invitationTokenHash?: string;
}

export class AppDbClient {
  private readonly pool: Pool;

  constructor(connectionString: string, poolOverride?: Pool) {
    this.pool =
      poolOverride ??
      new Pool({
        connectionString,
        max: 15,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      });
  }

  /**
   * Executes a callback inside an explicit PostgreSQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`)
   * with transaction-local (`SET LOCAL`) RLS context variables. Context is automatically cleared
   * by PostgreSQL when the transaction ends, preventing cross-request leakage across pooled connections.
   */
  public async withTransaction<T>(
    context: TxSecurityContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');

      if (context.organizationId) {
        await client.query(`SELECT pg_catalog.set_config('app.current_org_id', $1, true)`, [
          context.organizationId,
        ]);
      }
      if (context.userId) {
        await client.query(`SELECT pg_catalog.set_config('app.current_user_id', $1, true)`, [
          context.userId,
        ]);
      }
      if (context.invitationTokenHash) {
        await client.query(`SELECT pg_catalog.set_config('app.invitation_token_hash', $1, true)`, [
          context.invitationTokenHash,
        ]);
      }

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

  public async withUserTx<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.withTransaction({ userId }, fn);
  }

  public async withTenantTx<T>(
    context: TenantTxContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.withTransaction(context, fn);
  }

  public async ping(): Promise<boolean> {
    const result = await this.pool.query<{ ok: number }>('SELECT 1 AS ok');
    return result.rows[0]?.ok === 1;
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
