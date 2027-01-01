import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  listNotificationsQuerySchema,
  notificationIdParamsSchema,
} from './notification.schemas.js';
import { NotificationService } from './notification.service.js';
import { NotificationController } from './notification.controller.js';

/**
 * Tenant-scoped user notification routes mounted under:
 *   /api/v1/organizations/:orgId/notifications
 *
 * Every endpoint strictly restricts access to the authenticated caller's own
 * notifications (`user_id = req.tenant.userId`) within `req.tenant.organizationId`.
 */
export function createNotificationsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new NotificationService(dbPools);
  const controller = new NotificationController(service);

  const requireOrgMember = createRequireTenantContextMiddleware(dbPools, {
    permission: 'org:read',
  });

  router.get(
    '/',
    authenticate,
    requireOrgMember,
    validateRequest({ query: listNotificationsQuerySchema }),
    controller.listNotifications,
  );
  router.get('/unread-count', authenticate, requireOrgMember, controller.getUnreadCount);
  router.post('/read-all', authenticate, requireOrgMember, controller.markAllRead);
  router.get(
    '/:notificationId',
    authenticate,
    requireOrgMember,
    validateRequest({ params: notificationIdParamsSchema }),
    controller.getNotification,
  );
  router.patch(
    '/:notificationId/read',
    authenticate,
    requireOrgMember,
    validateRequest({ params: notificationIdParamsSchema }),
    controller.markRead,
  );
  router.delete(
    '/:notificationId',
    authenticate,
    requireOrgMember,
    validateRequest({ params: notificationIdParamsSchema }),
    controller.deleteNotification,
  );

  return router;
}
