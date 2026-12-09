import { Router } from 'express';
import type { Logger } from 'pino';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import type { ObjectStorage } from '../../lib/storage.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  createMilestoneBodySchema,
  createProjectBodySchema,
  listMilestonesQuerySchema,
  listProjectsQuerySchema,
  milestoneIdParamsSchema,
  projectIdParamsSchema,
  updateMilestoneBodySchema,
  updateProjectBodySchema,
} from './project.schemas.js';
import { ProjectService } from './project.service.js';
import { ProjectController } from './project.controller.js';
import { createProjectTasksRouter } from '../tasks/task.routes.js';
import { createProjectAttachmentsRouter } from '../attachments/attachment.routes.js';

export function createProjectsRouter(
  dbPools: DbPools,
  env: AppEnv,
  storage?: ObjectStorage,
  logger?: Logger,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new ProjectService(dbPools);
  const controller = new ProjectController(service);

  const requireProjectRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'project:read',
  });
  const requireProjectWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'project:write',
  });

  // Projects CRUD
  router.post(
    '/',
    authenticate,
    requireProjectWrite,
    validateRequest({ body: createProjectBodySchema }),
    controller.createProject,
  );
  router.get(
    '/',
    authenticate,
    requireProjectRead,
    validateRequest({ query: listProjectsQuerySchema }),
    controller.listProjects,
  );
  router.get(
    '/:projectId',
    authenticate,
    requireProjectRead,
    validateRequest({ params: projectIdParamsSchema }),
    controller.getProject,
  );
  router.patch(
    '/:projectId',
    authenticate,
    requireProjectWrite,
    validateRequest({ params: projectIdParamsSchema, body: updateProjectBodySchema }),
    controller.updateProject,
  );
  router.delete(
    '/:projectId',
    authenticate,
    requireProjectWrite,
    validateRequest({ params: projectIdParamsSchema }),
    controller.deleteProject,
  );

  // Milestones CRUD (project-scoped)
  router.post(
    '/:projectId/milestones',
    authenticate,
    requireProjectWrite,
    validateRequest({ params: projectIdParamsSchema, body: createMilestoneBodySchema }),
    controller.createMilestone,
  );
  router.get(
    '/:projectId/milestones',
    authenticate,
    requireProjectRead,
    validateRequest({ params: projectIdParamsSchema, query: listMilestonesQuerySchema }),
    controller.listMilestones,
  );
  router.get(
    '/:projectId/milestones/:milestoneId',
    authenticate,
    requireProjectRead,
    validateRequest({ params: milestoneIdParamsSchema }),
    controller.getMilestone,
  );
  router.patch(
    '/:projectId/milestones/:milestoneId',
    authenticate,
    requireProjectWrite,
    validateRequest({ params: milestoneIdParamsSchema, body: updateMilestoneBodySchema }),
    controller.updateMilestone,
  );
  router.delete(
    '/:projectId/milestones/:milestoneId',
    authenticate,
    requireProjectWrite,
    validateRequest({ params: milestoneIdParamsSchema }),
    controller.deleteMilestone,
  );

  // Tasks CRUD (project-scoped, Phase 3 Batch 3B)
  router.use('/:projectId/tasks', createProjectTasksRouter(dbPools, env));

  // Attachments listing (project-scoped, Phase 3 Batch 3C)
  if (storage) {
    router.use(
      '/:projectId/attachments',
      createProjectAttachmentsRouter(dbPools, env, storage, logger),
    );
  }

  return router;
}
