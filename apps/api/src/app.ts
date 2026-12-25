import express, { Router, type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import type { Logger } from 'pino';
import type { AppEnv } from './config/env.js';
import type { DbPools } from './db/dbPools.js';
import { ForbiddenError } from './lib/errors.js';
import { createMailer, type Mailer } from './lib/mailer.js';
import { createObjectStorage, type ObjectStorage } from './lib/storage.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { createMetricsMiddleware } from './middleware/metrics.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createHealthRouter } from './modules/health/health.routes.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createOrganizationsRouter } from './modules/organizations/org.routes.js';
import { createInvitationsPublicRouter } from './modules/invitations/invitation.routes.js';
import { createPlatformAuditRouter } from './modules/platform-audit/platformAudit.routes.js';
import { createBillingWebhookRouter } from './modules/billing/billing.routes.js';
import { createDocsRouter } from './modules/docs/docs.routes.js';

export interface CreateAppOptions {
  env: AppEnv;
  dbPools: DbPools;
  logger: Logger;
  mailer?: Mailer;
  storage?: ObjectStorage;
  mountApiRoutes?: (apiV1Router: Router) => void;
}

export function createApp(options: CreateAppOptions): Express {
  const { env, dbPools, logger, mountApiRoutes } = options;
  const mailer = options.mailer ?? createMailer(env);
  const storage = options.storage ?? createObjectStorage(env);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY_HOPS);

  // 1. Correlation ID on every request and response
  app.use(requestIdMiddleware);

  // 2. Bounded-cardinality operational HTTP metrics
  app.use(createMetricsMiddleware());

  // 3. HTTP security headers
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );

  // 3. Strict origin allowlist CORS (no wildcard when credentials are enabled)
  const allowedOrigins = new Set(env.CORS_ORIGINS);
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow non-browser / server-to-server requests with no Origin header
        if (!origin) {
          callback(null, true);
          return;
        }
        if (allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(new ForbiddenError('Origin not allowed by CORS policy', 'CORS_ORIGIN_DENIED'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'X-File-Name'],
      exposedHeaders: ['X-Request-Id', 'Content-Disposition'],
    }),
  );

  // 4. Signed cookie & bounded JSON parsing (bypass JSON parser on raw binary attachment uploads)
  // Capture exact raw request bytes via `verify` for cryptographic webhook HMAC verification.
  app.use(cookieParser(env.COOKIE_SECRET));
  const jsonParser = express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  });
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path.endsWith('/attachments')) {
      next();
      return;
    }
    jsonParser(req, res, next);
  });

  // 5. Health, readiness & internal metrics endpoints (unthrottled for local/orchestrator probes)
  app.use('/', createHealthRouter(dbPools, env));

  // 6. Rate-limited versioned API router
  const apiRateLimiter = createRateLimiter({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX_REQUESTS,
  });

  const apiV1Router = Router();
  apiV1Router.use('/auth', createAuthRouter(dbPools, env));
  apiV1Router.use(
    '/organizations',
    createOrganizationsRouter(dbPools, env, mailer, storage, logger),
  );
  apiV1Router.use('/invitations', createInvitationsPublicRouter(dbPools, env, mailer));
  apiV1Router.use('/platform', createPlatformAuditRouter(dbPools, env));
  apiV1Router.use('/webhooks/billing', createBillingWebhookRouter(dbPools, env));
  apiV1Router.use('/', createDocsRouter());
  if (mountApiRoutes) {
    mountApiRoutes(apiV1Router);
  }
  app.use('/api/v1', apiRateLimiter, apiV1Router);

  // 7. 404 & centralized safe error handling
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
