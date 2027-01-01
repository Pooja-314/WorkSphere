import { Router } from 'express';
import type { Logger } from 'pino';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import type { ObjectStorage } from '../../lib/storage.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import { createTaskCommentsRouter } from '../comments/comment.routes.js';
import { createTaskAttachmentsRouter } from '../attachments/attachment.routes.js';
import {
  createTaskBodySchema,
  listOrgTasksQuerySchema,
  listTaskActivitiesQuerySchema,
  listTasksQuerySchema,
  projectTasksParamsSchema,
  taskIdParamsSchema,
  updateTaskBodySchema,
} from './task.schemas.js';
import { TaskService } from './task.service.js';
import { TaskController } from './task.controller.js';

/**
 * Project-scoped task routes mounted under:
 *   /api/v1/organizations/:orgId/projects/:projectId/tasks
 */
export function createProjectTasksRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new TaskService(dbPools);
  const controller = new TaskController(service);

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
    validateRequest({ params: projectTasksParamsSchema, body: createTaskBodySchema }),
    controller.createTask,
  );
  router.get(
    '/',
    authenticate,
    requireTaskRead,
    validateRequest({ params: projectTasksParamsSchema, query: listTasksQuerySchema }),
    controller.listProjectTasks,
  );

  return router;
}

/**
 * Task-scoped routes mounted under:
 *   /api/v1/organizations/:orgId/tasks
 */
export function createTasksRouter(
  dbPools: DbPools,
  env: AppEnv,
  storage?: ObjectStorage,
  logger?: Logger,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new TaskService(dbPools);
  const controller = new TaskController(service);

  const requireTaskRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:read',
  });
  const requireTaskWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:write',
  });

  router.get(
    '/',
    authenticate,
    requireTaskRead,
    validateRequest({ query: listOrgTasksQuerySchema }),
    controller.listOrgTasks,
  );
  router.get(
    '/:taskId',
    authenticate,
    requireTaskRead,
    validateRequest({ params: taskIdParamsSchema }),
    controller.getTask,
  );
  router.patch(
    '/:taskId',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: taskIdParamsSchema, body: updateTaskBodySchema }),
    controller.updateTask,
  );
  router.delete(
    '/:taskId',
    authenticate,
    requireTaskWrite,
    validateRequest({ params: taskIdParamsSchema }),
    controller.deleteTask,
  );
  router.get(
    '/:taskId/activities',
    authenticate,
    requireTaskRead,
    validateRequest({ params: taskIdParamsSchema, query: listTaskActivitiesQuerySchema }),
    controller.listTaskActivities,
  );

  // Task-scoped Comments & Attachments (Phase 3 Batch 3C)
  router.use('/:taskId/comments', createTaskCommentsRouter(dbPools, env));
  if (storage) {
    router.use('/:taskId/attachments', createTaskAttachmentsRouter(dbPools, env, storage, logger));
  }

  return router;
}
