import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  createWebhookBodySchema,
  deliveryIdParamsSchema,
  listDeliveriesQuerySchema,
  listWebhooksQuerySchema,
  updateWebhookBodySchema,
  webhookIdParamsSchema,
} from './webhook.schemas.js';
import { WebhookService, type WebhookServiceOptions } from './webhook.service.js';
import { WebhookController } from './webhook.controller.js';

/**
 * Tenant-scoped Outbound Webhooks routes mounted under:
 *   /api/v1/organizations/:orgId/webhooks
 */
export function createWebhooksRouter(
  dbPools: DbPools,
  env: AppEnv,
  options?: WebhookServiceOptions,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new WebhookService(dbPools, env, options);
  const controller = new WebhookController(service);

  const requireWebhookRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'webhook:read',
  });
  const requireWebhookWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'webhook:write',
  });

  // Delivery-specific routes MUST be registered before `/:webhookId` to avoid param collisions
  router.get(
    '/deliveries/:deliveryId',
    authenticate,
    requireWebhookRead,
    validateRequest({ params: deliveryIdParamsSchema }),
    controller.getDelivery,
  );
  router.post(
    '/deliveries/:deliveryId/replay',
    authenticate,
    requireWebhookWrite,
    validateRequest({ params: deliveryIdParamsSchema }),
    controller.replayDelivery,
  );

  // Endpoint CRUD & secret management
  router.post(
    '/',
    authenticate,
    requireWebhookWrite,
    validateRequest({ body: createWebhookBodySchema }),
    controller.createEndpoint,
  );
  router.get(
    '/',
    authenticate,
    requireWebhookRead,
    validateRequest({ query: listWebhooksQuerySchema }),
    controller.listEndpoints,
  );
  router.get(
    '/:webhookId',
    authenticate,
    requireWebhookRead,
    validateRequest({ params: webhookIdParamsSchema }),
    controller.getEndpoint,
  );
  router.patch(
    '/:webhookId',
    authenticate,
    requireWebhookWrite,
    validateRequest({ params: webhookIdParamsSchema, body: updateWebhookBodySchema }),
    controller.updateEndpoint,
  );
  router.delete(
    '/:webhookId',
    authenticate,
    requireWebhookWrite,
    validateRequest({ params: webhookIdParamsSchema }),
    controller.deleteEndpoint,
  );
  router.post(
    '/:webhookId/rotate-secret',
    authenticate,
    requireWebhookWrite,
    validateRequest({ params: webhookIdParamsSchema }),
    controller.rotateSecret,
  );
  router.post(
    '/:webhookId/reencrypt',
    authenticate,
    requireWebhookWrite,
    validateRequest({ params: webhookIdParamsSchema }),
    controller.reencryptSecret,
  );
  router.get(
    '/:webhookId/deliveries',
    authenticate,
    requireWebhookRead,
    validateRequest({ params: webhookIdParamsSchema, query: listDeliveriesQuerySchema }),
    controller.listDeliveries,
  );

  return router;
}
