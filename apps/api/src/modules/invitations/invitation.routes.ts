import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import type { Mailer } from '../../lib/mailer.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { validateRequest } from '../../middleware/validate.js';
import { invitationTokenBodySchema } from './invitation.schemas.js';
import { InvitationService } from './invitation.service.js';
import { InvitationController } from './invitation.controller.js';

export function createInvitationsPublicRouter(
  dbPools: DbPools,
  env: AppEnv,
  mailer: Mailer,
): Router {
  const router = Router();
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new InvitationService(
    dbPools,
    mailer,
    env.CORS_ORIGINS[0] ?? 'http://localhost:3000',
  );
  const controller = new InvitationController(service);

  const inviteRateLimiter = createRateLimiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.AUTH_RATE_LIMIT_MAX_REQUESTS,
    message: 'Too many invitation attempts, please try again later',
  });

  router.post(
    '/validate',
    inviteRateLimiter,
    authenticate,
    validateRequest({ body: invitationTokenBodySchema }),
    controller.validate,
  );
  router.post(
    '/accept',
    inviteRateLimiter,
    authenticate,
    validateRequest({ body: invitationTokenBodySchema }),
    controller.accept,
  );

  return router;
}
