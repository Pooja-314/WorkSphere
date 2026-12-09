import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequirePlatformAdminMiddleware } from '../../middleware/requirePlatformAdmin.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  auditLogsQuerySchema,
  type AuditLogsQuery,
  type AuditLogDto,
} from '../audit/audit.schemas.js';
import type { PlatformAuditLogRow } from './platformAuditDbClient.js';

function toPlatformAuditLogDto(row: PlatformAuditLogRow): AuditLogDto {
  return {
    id: row.id,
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

export class PlatformAuditService {
  constructor(private readonly dbPools: DbPools) {}

  public async listPlatformAuditLogs(query: AuditLogsQuery): Promise<{
    logs: AuditLogDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    const { rows, total } = await this.dbPools.platformAuditDb.listLogs({
      limit: query.limit,
      offset: query.offset,
      action: query.action,
      resourceType: query.resourceType,
      actorId: query.actorId,
    });
    return {
      logs: rows.map(toPlatformAuditLogDto),
      pagination: {
        total,
        limit: query.limit,
        offset: query.offset,
      },
    };
  }
}

export function createPlatformAuditRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const requirePlatformAdmin = createRequirePlatformAdminMiddleware(dbPools);
  const service = new PlatformAuditService(dbPools);

  router.get(
    '/audit-logs',
    authenticate,
    requirePlatformAdmin,
    validateRequest({ query: auditLogsQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const query = req.query as unknown as AuditLogsQuery;
        const result = await service.listPlatformAuditLogs(query);
        res.status(200).json({
          ...result,
          requestId: req.requestId,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
