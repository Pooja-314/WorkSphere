import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import { TenantAuditRepository, toTenantAuditLogDto } from './audit.repository.js';
import type { AuditLogDto, AuditLogsQuery } from './audit.schemas.js';

export interface PaginatedAuditLogsResult {
  logs: AuditLogDto[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
  };
}

export class TenantAuditService {
  private readonly repo: TenantAuditRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: TenantAuditRepository,
  ) {
    this.repo = repo ?? new TenantAuditRepository();
  }

  public async listOrganizationAuditLogs(
    tenant: TenantContext,
    query: AuditLogsQuery,
  ): Promise<PaginatedAuditLogsResult> {
    assertOrgPermission(tenant.role, 'audit:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const { rows, total } = await this.repo.listTenantLogs(
          client,
          tenant.organizationId,
          query,
        );
        return {
          logs: rows.map(toTenantAuditLogDto),
          pagination: {
            total,
            limit: query.limit,
            offset: query.offset,
          },
        };
      },
    );
  }
}
