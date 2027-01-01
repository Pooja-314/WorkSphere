import { Router } from 'express';
import type { Logger } from 'pino';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import type { Mailer } from '../../lib/mailer.js';
import type { ObjectStorage } from '../../lib/storage.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import { auditLogsQuerySchema } from '../audit/audit.schemas.js';
import { TenantAuditService } from '../audit/audit.service.js';
import { TenantAuditController } from '../audit/audit.controller.js';
import {
  createInvitationBodySchema,
  invitationIdParamsSchema,
} from '../invitations/invitation.schemas.js';
import { InvitationService } from '../invitations/invitation.service.js';
import { InvitationController } from '../invitations/invitation.controller.js';
import { createTeamsRouter } from '../teams/team.routes.js';
import { createProjectsRouter } from '../projects/project.routes.js';
import { createTasksRouter } from '../tasks/task.routes.js';
import { createCommentsRouter } from '../comments/comment.routes.js';
import { createAttachmentsRouter } from '../attachments/attachment.routes.js';
import { createNotificationsRouter } from '../notifications/notification.routes.js';
import { createWorkflowsRouter } from '../workflows/workflow.routes.js';
import { createWebhooksRouter } from '../webhooks/webhook.routes.js';
import { createRealtimeRouter } from '../realtime/realtime.routes.js';
import { createOrgBillingRouter } from '../billing/billing.routes.js';
import { createAnalyticsRouter } from '../analytics/analytics.routes.js';
import {
  createOrganizationBodySchema,
  memberUserIdParamsSchema,
  switchOrganizationBodySchema,
  updateMemberRoleBodySchema,
  updateOrganizationBodySchema,
} from './org.schemas.js';
import { OrganizationService } from './org.service.js';
import { OrganizationController } from './org.controller.js';

export function createOrganizationsRouter(
  dbPools: DbPools,
  env: AppEnv,
  mailer: Mailer,
  storage: ObjectStorage,
  logger?: Logger,
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new OrganizationService(dbPools);
  const controller = new OrganizationController(service);
  const invitationService = new InvitationService(
    dbPools,
    mailer,
    env.CORS_ORIGINS[0] ?? 'http://localhost:3000',
  );
  const invitationController = new InvitationController(invitationService);
  const auditService = new TenantAuditService(dbPools);
  const auditController = new TenantAuditController(auditService);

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
  const requireInvitationManage = createRequireTenantContextMiddleware(dbPools, {
    permission: 'invitation:manage',
  });
  const requireAuditRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'audit:read',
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

  // Tenant-scoped invitation management routes (OWNER only)
  router.post(
    '/:orgId/invitations',
    authenticate,
    requireInvitationManage,
    validateRequest({ body: createInvitationBodySchema }),
    invitationController.create,
  );
  router.get(
    '/:orgId/invitations',
    authenticate,
    requireInvitationManage,
    invitationController.list,
  );
  router.delete(
    '/:orgId/invitations/:invitationId',
    authenticate,
    requireInvitationManage,
    validateRequest({ params: invitationIdParamsSchema }),
    invitationController.revoke,
  );

  // Tenant-scoped audit logs (OWNER and AUDITOR read-only)
  router.get(
    '/:orgId/audit-logs',
    authenticate,
    requireAuditRead,
    validateRequest({ query: auditLogsQuerySchema }),
    auditController.listOrganizationLogs,
  );

  // Tenant-scoped Teams, Projects & Milestones (Phase 3 Batch 3A)
  router.use('/:orgId/teams', createTeamsRouter(dbPools, env));
  router.use('/:orgId/projects', createProjectsRouter(dbPools, env, storage, logger));

  // Tenant-scoped Tasks, Subtasks & Activity Timeline (Phase 3 Batch 3B)
  router.use('/:orgId/tasks', createTasksRouter(dbPools, env, storage, logger));

  // Tenant-scoped Comments & Attachments (Phase 3 Batch 3C)
  router.use('/:orgId/comments', createCommentsRouter(dbPools, env));
  router.use('/:orgId/attachments', createAttachmentsRouter(dbPools, env, storage, logger));

  // Tenant-scoped Notifications (Phase 4 Batch 4B)
  router.use('/:orgId/notifications', createNotificationsRouter(dbPools, env));

  // Tenant-scoped Workflow Automation (Phase 4 Batch 4C)
  router.use('/:orgId/workflows', createWorkflowsRouter(dbPools, env));

  // Tenant-scoped Outbound Webhooks (Phase 4 Batch 4D)
  router.use('/:orgId/webhooks', createWebhooksRouter(dbPools, env));

  // Tenant-scoped Real-Time SSE, Sandbox Billing & FastAPI Analytics (A06 / A07 / A08)
  router.use('/:orgId/events', createRealtimeRouter(dbPools, env));
  router.use('/:orgId/billing', createOrgBillingRouter(dbPools, env));
  router.use('/:orgId/analytics', createAnalyticsRouter(dbPools, env));

  return router;
}
