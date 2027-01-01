import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors.js';
import type { AuditLogsQuery } from './audit.schemas.js';
import type { TenantAuditService } from './audit.service.js';

export class TenantAuditController {
  constructor(private readonly auditService: TenantAuditService) {}

  public readonly listOrganizationLogs = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      if (!req.tenant) {
        throw new UnauthorizedError('Tenant context required', 'UNAUTHORIZED');
      }
      const query = req.query as unknown as AuditLogsQuery;
      const result = await this.auditService.listOrganizationAuditLogs(req.tenant, query);
      res.status(200).json({
        ...result,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  };
}
