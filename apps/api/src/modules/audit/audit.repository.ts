import type { PoolClient } from 'pg';
import type { AuditLogDto, AuditLogsQuery } from './audit.schemas.js';

export interface TenantAuditLogRow {
  id: string;
  organization_id: string;
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: Record<string, unknown> | null;
  correlation_id: string;
  ip_address: string | null;
  created_at: Date;
}

export function toTenantAuditLogDto(row: TenantAuditLogRow): AuditLogDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    actorId: row.actor_id,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    metadata: row.metadata,
    correlationId: row.correlation_id,
    ipAddress: row.ip_address,
    createdAt: row.created_at.toISOString(),
  };
}

export class TenantAuditRepository {
  public async listTenantLogs(
    client: PoolClient,
    organizationId: string,
    query: AuditLogsQuery,
  ): Promise<{ rows: TenantAuditLogRow[]; total: number }> {
    const conditions = ['organization_id = $1'];
    const values: unknown[] = [organizationId];

    if (query.action) {
      values.push(query.action);
      conditions.push(`action = $${values.length}`);
    }
    if (query.resourceType) {
      values.push(query.resourceType);
      conditions.push(`resource_type = $${values.length}`);
    }
    if (query.actorId) {
      values.push(query.actorId);
      conditions.push(`actor_id = $${values.length}`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;

    const [dataRes, countRes] = await Promise.all([
      client.query<TenantAuditLogRow>(
        `SELECT id, organization_id, actor_id, action, resource_type, resource_id, metadata, correlation_id, ip_address, created_at
         FROM public.audit_logs
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...values, query.limit, query.offset],
      ),
      client.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM public.audit_logs ${whereClause}`,
        values,
      ),
    ]);

    return {
      rows: dataRes.rows,
      total: countRes.rows[0]?.total ?? 0,
    };
  }
}
