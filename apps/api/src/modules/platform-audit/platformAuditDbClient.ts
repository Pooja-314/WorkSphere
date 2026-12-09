import { Pool } from 'pg';

export interface PlatformAuditLogRow {
  id: string;
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: Record<string, unknown> | null;
  correlation_id: string;
  ip_address: string | null;
  created_at: Date;
}

/**
 * Isolated PostgreSQL client authenticating strictly as `worksphere_platform_auditor`.
 * This role has SELECT-only privilege on `public.platform_audit_logs` and ZERO access
 * to any tenant table.
 */
export class PlatformAuditDbClient {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  public async listLogs(params: {
    limit: number;
    offset: number;
    action?: string;
    resourceType?: string;
    actorId?: string;
  }): Promise<{ rows: PlatformAuditLogRow[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (params.action) {
      values.push(params.action);
      conditions.push(`action = $${values.length}`);
    }
    if (params.resourceType) {
      values.push(params.resourceType);
      conditions.push(`resource_type = $${values.length}`);
    }
    if (params.actorId) {
      values.push(params.actorId);
      conditions.push(`actor_id = $${values.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;

    const [dataRes, countRes] = await Promise.all([
      this.pool.query<PlatformAuditLogRow>(
        `SELECT id, actor_id, action, resource_type, resource_id, metadata, correlation_id, ip_address, created_at
         FROM public.platform_audit_logs
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...values, params.limit, params.offset],
      ),
      this.pool.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM public.platform_audit_logs ${whereClause}`,
        values,
      ),
    ]);
    return {
      rows: dataRes.rows,
      total: countRes.rows[0]?.total ?? 0,
    };
  }

  public async ping(): Promise<boolean> {
    const result = await this.pool.query<{ ok: number }>('SELECT 1 AS ok');
    return result.rows[0]?.ok === 1;
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
