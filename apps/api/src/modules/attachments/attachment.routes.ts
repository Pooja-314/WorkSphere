import express, { Router } from 'express';
import type { Logger } from 'pino';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import type { ObjectStorage } from '../../lib/storage.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  attachmentIdParamsSchema,
  listAttachmentsQuerySchema,
  projectAttachmentsParamsSchema,
  taskAttachmentsParamsSchema,
} from './attachment.schemas.js';
import { AttachmentService } from './attachment.service.js';
import { AttachmentController } from './attachment.controller.js';

/**
 * Task-scoped attachment routes mounted under:
 *   /api/v1/organizations/:orgId/tasks/:taskId/attachments
 */
export function createTaskAttachmentsRouter(
  dbPools: DbPools,
  env: AppEnv,
  storage: ObjectStorage,
  logger?: Logger,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new AttachmentService(dbPools, storage, env.ATTACHMENT_MAX_BYTES, logger);
  const controller = new AttachmentController(service);

  const requireTaskRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:read',
  });
  const requireTaskWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:write',
  });

  const rawBodyParser = express.raw({
    type: '*/*',
    limit: env.ATTACHMENT_MAX_BYTES,
  });

  router.post(
    '/',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: taskAttachmentsParamsSchema }),
    rawBodyParser,
    controller.uploadAttachment,
  );
  router.get(
    '/',
    authenticate,
    requireTaskRead,
    validateRequest({ params: taskAttachmentsParamsSchema, query: listAttachmentsQuerySchema }),
    controller.listTaskAttachments,
  );

  return router;
}

/**
 * Project-scoped attachment listing mounted under:
 *   /api/v1/organizations/:orgId/projects/:projectId/attachments
 */
export function createProjectAttachmentsRouter(
  dbPools: DbPools,
  env: AppEnv,
  storage: ObjectStorage,
  logger?: Logger,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new AttachmentService(dbPools, storage, env.ATTACHMENT_MAX_BYTES, logger);
  const controller = new AttachmentController(service);

  const requireTaskRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:read',
  });

  router.get(
    '/',
    authenticate,
    requireTaskRead,
    validateRequest({ params: projectAttachmentsParamsSchema, query: listAttachmentsQuerySchema }),
    controller.listProjectAttachments,
  );

  return router;
}

/**
 * Attachment-scoped routes mounted under:
 *   /api/v1/organizations/:orgId/attachments
 */
export function createAttachmentsRouter(
  dbPools: DbPools,
  env: AppEnv,
  storage: ObjectStorage,
  logger?: Logger,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new AttachmentService(dbPools, storage, env.ATTACHMENT_MAX_BYTES, logger);
  const controller = new AttachmentController(service);

  const requireTaskRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:read',
  });
  const requireTaskWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:write',
  });

  router.get(
    '/:attachmentId',
    authenticate,
    requireTaskRead,
    validateRequest({ params: attachmentIdParamsSchema }),
    controller.getAttachmentMetadata,
  );
  router.get(
    '/:attachmentId/download',
    authenticate,
    requireTaskRead,
    validateRequest({ params: attachmentIdParamsSchema }),
    controller.downloadAttachment,
  );
  router.delete(
    '/:attachmentId',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: attachmentIdParamsSchema }),
    controller.deleteAttachment,
  );

  return router;
}
