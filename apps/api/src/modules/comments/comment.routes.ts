import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  commentIdParamsSchema,
  createCommentBodySchema,
  listCommentsQuerySchema,
  taskCommentsParamsSchema,
  updateCommentBodySchema,
} from './comment.schemas.js';
import { CommentService } from './comment.service.js';
import { CommentController } from './comment.controller.js';

/**
 * Task-scoped comment routes mounted under:
 *   /api/v1/organizations/:orgId/tasks/:taskId/comments
 */
export function createTaskCommentsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new CommentService(dbPools);
  const controller = new CommentController(service);

  const requireTaskRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:read',
  });
  const requireTaskWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:write',
  });

  router.post(
    '/',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: taskCommentsParamsSchema, body: createCommentBodySchema }),
    controller.createComment,
  );
  router.get(
    '/',
    authenticate,
    requireTaskRead,
    validateRequest({ params: taskCommentsParamsSchema, query: listCommentsQuerySchema }),
    controller.listTaskComments,
  );

  return router;
}

/**
 * Comment-scoped routes mounted under:
 *   /api/v1/organizations/:orgId/comments
 */
export function createCommentsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new CommentService(dbPools);
  const controller = new CommentController(service);

  const requireTaskWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:write',
  });

  router.patch(
    '/:commentId',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: commentIdParamsSchema, body: updateCommentBodySchema }),
    controller.updateComment,
  );
  router.delete(
    '/:commentId',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: commentIdParamsSchema }),
    controller.deleteComment,
  );

  return router;
}
