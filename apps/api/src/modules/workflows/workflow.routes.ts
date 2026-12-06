import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  createWorkflowBodySchema,
  listWorkflowExecutionsQuerySchema,
  listWorkflowsQuerySchema,
  updateWorkflowBodySchema,
  workflowIdParamsSchema,
} from './workflow.schemas.js';
import { WorkflowService } from './workflow.service.js';
import { WorkflowController } from './workflow.controller.js';

/**
 * Tenant-scoped Workflow Automation routes mounted under:
 *   /api/v1/organizations/:orgId/workflows
 */
export function createWorkflowsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new WorkflowService(dbPools);
  const controller = new WorkflowController(service);

  const requireWorkflowRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'workflow:read',
  });
  const requireWorkflowWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'workflow:write',
  });

  router.post(
    '/',
    authenticate,
    requireWorkflowWrite,
    validateRequest({ body: createWorkflowBodySchema }),
    controller.createWorkflow,
  );
  router.get(
    '/',
    authenticate,
    requireWorkflowRead,
    validateRequest({ query: listWorkflowsQuerySchema }),
    controller.listWorkflows,
  );
  router.get(
    '/:workflowId',
    authenticate,
    requireWorkflowRead,
    validateRequest({ params: workflowIdParamsSchema }),
    controller.getWorkflow,
  );
  router.patch(
    '/:workflowId',
    authenticate,
    requireWorkflowWrite,
    validateRequest({ params: workflowIdParamsSchema, body: updateWorkflowBodySchema }),
    controller.updateWorkflow,
  );
  router.delete(
    '/:workflowId',
    authenticate,
    requireWorkflowWrite,
    validateRequest({ params: workflowIdParamsSchema }),
    controller.deleteWorkflow,
  );
  router.get(
    '/:workflowId/executions',
    authenticate,
    requireWorkflowRead,
    validateRequest({ params: workflowIdParamsSchema, query: listWorkflowExecutionsQuerySchema }),
    controller.listExecutions,
  );

  return router;
}
