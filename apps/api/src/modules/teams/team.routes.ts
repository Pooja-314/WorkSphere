import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  addTeamMemberBodySchema,
  createTeamBodySchema,
  listTeamsQuerySchema,
  teamIdParamsSchema,
  teamMemberParamsSchema,
  updateTeamBodySchema,
} from './team.schemas.js';
import { TeamService } from './team.service.js';
import { TeamController } from './team.controller.js';

export function createTeamsRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new TeamService(dbPools);
  const controller = new TeamController(service);

  const requireTeamRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'team:read',
  });
  const requireTeamWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'team:write',
  });

  router.post(
    '/',
    authenticate,
    requireTeamWrite,
    validateRequest({ body: createTeamBodySchema }),
    controller.create,
  );
  router.get(
    '/',
    authenticate,
    requireTeamRead,
    validateRequest({ query: listTeamsQuerySchema }),
    controller.list,
  );
  router.get(
    '/:teamId',
    authenticate,
    requireTeamRead,
    validateRequest({ params: teamIdParamsSchema }),
    controller.getById,
  );
  router.patch(
    '/:teamId',
    authenticate,
    requireTeamWrite,
    validateRequest({ params: teamIdParamsSchema, body: updateTeamBodySchema }),
    controller.update,
  );
  router.delete(
    '/:teamId',
    authenticate,
    requireTeamWrite,
    validateRequest({ params: teamIdParamsSchema }),
    controller.remove,
  );

  router.get(
    '/:teamId/members',
    authenticate,
    requireTeamRead,
    validateRequest({ params: teamIdParamsSchema }),
    controller.listMembers,
  );
  router.post(
    '/:teamId/members',
    authenticate,
    requireTeamWrite,
    validateRequest({ params: teamIdParamsSchema, body: addTeamMemberBodySchema }),
    controller.addMember,
  );
  router.delete(
    '/:teamId/members/:userId',
    authenticate,
    requireTeamWrite,
    validateRequest({ params: teamMemberParamsSchema }),
    controller.removeMember,
  );

  return router;
}
