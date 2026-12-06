import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  createOrganizationBodySchema,
  memberUserIdParamsSchema,
  switchOrganizationBodySchema,
  updateMemberRoleBodySchema,
  updateOrganizationBodySchema,
} from './org.schemas.js';
import { OrganizationService } from './org.service.js';
import { OrganizationController } from './org.controller.js';

export function createOrganizationsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new OrganizationService(dbPools);
  const controller = new OrganizationController(service);

  const requireOrgRead = createRequireTenantContextMiddleware(dbPools, { permission: 'org:read' });
  const requireOrgUpdate = createRequireTenantContextMiddleware(dbPools, {
    permission: 'org:update',
  });
  const requireMemberRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'membership:read',
  });
  const requireMemberUpdateRole = createRequireTenantContextMiddleware(dbPools, {
    permission: 'membership:update_role',
  });
  const requireMemberRemove = createRequireTenantContextMiddleware(dbPools, {
    permission: 'membership:remove_other',
  });
  const requireMemberLeave = createRequireTenantContextMiddleware(dbPools, {
    permission: 'membership:leave_self',
  });

  // Authenticated user-level organization routes
  router.post(
    '/',
    authenticate,
    validateRequest({ body: createOrganizationBodySchema }),
    controller.create,
  );
  router.get('/', authenticate, controller.list);
  router.post(
    '/switch',
    authenticate,
    validateRequest({ body: switchOrganizationBodySchema }),
    controller.switchActive,
  );

  // Tenant-scoped organization routes (verified DB membership + RBAC)
  router.get('/:orgId', authenticate, requireOrgRead, controller.getById);
  router.patch(
    '/:orgId',
    authenticate,
    requireOrgUpdate,
    validateRequest({ body: updateOrganizationBodySchema }),
    controller.update,
  );

  // Tenant-scoped membership routes
  router.get('/:orgId/members', authenticate, requireMemberRead, controller.listMembers);
  router.get(
    '/:orgId/members/:userId',
    authenticate,
    requireMemberRead,
    validateRequest({ params: memberUserIdParamsSchema }),
    controller.getMember,
  );
  router.patch(
    '/:orgId/members/:userId',
    authenticate,
    requireMemberUpdateRole,
    validateRequest({ params: memberUserIdParamsSchema, body: updateMemberRoleBodySchema }),
    controller.updateMemberRole,
  );
  router.delete(
    '/:orgId/members/:userId',
    authenticate,
    requireMemberRemove,
    validateRequest({ params: memberUserIdParamsSchema }),
    controller.removeMember,
  );
  router.post('/:orgId/leave', authenticate, requireMemberLeave, controller.leave);

  return router;
}
