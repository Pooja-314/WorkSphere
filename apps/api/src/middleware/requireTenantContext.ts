import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { OrganizationRole } from '@worksphere/shared-types';
import type { DbPools } from '../db/dbPools.js';
import { ForbiddenError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { hasOrgPermission, type OrgPermission } from '../lib/rbac.js';

const uuidSchema = z.string().uuid('Invalid organization ID');

export interface RequireTenantContextOptions {
  orgIdParam?: string;
  allowedRoles?: readonly OrganizationRole[];
  permission?: OrgPermission;
}

interface VerifiedMembershipRow {
  organization_id: string;
  user_id: string;
  role: OrganizationRole;
  is_active: boolean;
}

/**
 * Resolves and verifies the authenticated user's membership and authoritative role
 * directly from PostgreSQL (`public.memberships` + `public.users.is_active`).
 *
 * Security guarantees:
 * - Never trusts client-supplied roles or JWT org claims.
 * - Never sets `app.current_org_id` before membership is verified.
 * - Denies by default with generic 403 responses to prevent tenant enumeration.
 */
export function createRequireTenantContextMiddleware(
  dbPools: DbPools,
  options: RequireTenantContextOptions = {},
) {
  const paramName = options.orgIdParam ?? 'orgId';

  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
      }

      const rawOrgId = req.params[paramName];
      const parsedOrgId = uuidSchema.safeParse(rawOrgId);
      if (!parsedOrgId.success) {
        throw new ValidationError('Invalid organization identifier', [
          { location: 'params', path: paramName, message: 'Must be a valid UUID' },
        ]);
      }

      const orgId = parsedOrgId.data;
      const userId = req.user.id;

      const row = await dbPools.appDb.withUserTx(userId, async (client) => {
        const res = await client.query<VerifiedMembershipRow>(
          `SELECT m.organization_id, m.user_id, m.role, u.is_active
           FROM public.memberships m
           JOIN public.users u ON u.id = m.user_id
           WHERE m.organization_id = $1 AND m.user_id = $2`,
          [orgId, userId],
        );
        return res.rows[0] ?? null;
      });

      if (!row) {
        throw new ForbiddenError(
          'You do not have access to this organization',
          'ORGANIZATION_ACCESS_DENIED',
        );
      }

      if (!row.is_active) {
        throw new ForbiddenError('Account is inactive', 'ACCOUNT_INACTIVE');
      }

      if (options.allowedRoles && !options.allowedRoles.includes(row.role)) {
        throw new ForbiddenError(
          'You do not have permission to perform this action',
          'INSUFFICIENT_PERMISSIONS',
        );
      }

      if (options.permission && !hasOrgPermission(row.role, options.permission)) {
        throw new ForbiddenError(
          'You do not have permission to perform this action',
          'INSUFFICIENT_PERMISSIONS',
        );
      }

      req.tenant = {
        organizationId: row.organization_id,
        userId: row.user_id,
        role: row.role,
      };

      next();
    } catch (error) {
      next(error);
    }
  };
}
