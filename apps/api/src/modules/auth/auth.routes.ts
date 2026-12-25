import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { createRequireTrustedOriginMiddleware } from '../../middleware/requireTrustedOrigin.js';
import { validateRequest } from '../../middleware/validate.js';
import { loginBodySchema, registerBodySchema, updateProfileBodySchema } from './auth.schemas.js';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';

export function createAuthRouter(dbPools: DbPools, env: AppEnv): Router {
  const router = Router();
  const authService = new AuthService(dbPools, env);
  const authController = new AuthController(authService, env);
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const requireTrustedOrigin = createRequireTrustedOriginMiddleware(env.CORS_ORIGINS);

  const authRateLimiter = createRateLimiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.AUTH_RATE_LIMIT_MAX_REQUESTS,
    message: 'Too many authentication attempts, please try again later',
  });

  router.post(
    '/register',
    authRateLimiter,
    validateRequest({ body: registerBodySchema }),
    authController.register,
  );
  router.post(
    '/login',
    authRateLimiter,
    validateRequest({ body: loginBodySchema }),
    authController.login,
  );
  // Every page load refreshes the session, so it must not use up the sign-in attempts
  const refreshRateLimiter = createRateLimiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX_REQUESTS,
  });
  router.post('/refresh', refreshRateLimiter, requireTrustedOrigin, authController.refresh);
  router.post('/logout', requireTrustedOrigin, authController.logout);
  router.post('/logout-all', authenticate, authController.logoutAll);
  router.get('/me', authenticate, authController.me);
  router.patch(
    '/me',
    authenticate,
    validateRequest({ body: updateProfileBodySchema }),
    authController.updateMe,
  );

  return router;
}
