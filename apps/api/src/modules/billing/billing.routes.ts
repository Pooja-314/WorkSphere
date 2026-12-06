import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { ValidationError } from '../../lib/errors.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import {
  sandboxBillingWebhookBodySchema,
  sandboxCheckoutIntentBodySchema,
  type SandboxCheckoutIntentBody,
} from './billing.schemas.js';
import {
  BILLING_SIGNATURE_HEADER,
  BillingService,
  type BillingServiceOptions,
} from './billing.service.js';

function extractRawPayload(req: Request): { rawPayload: string; parsedBody: unknown } {
  const reqWithRaw = req as Request & { rawBody?: Buffer | string };
  if (reqWithRaw.rawBody !== undefined) {
    const rawPayload = Buffer.isBuffer(reqWithRaw.rawBody)
      ? reqWithRaw.rawBody.toString('utf8')
      : reqWithRaw.rawBody;
    return { rawPayload, parsedBody: req.body };
  }

  if (Buffer.isBuffer(req.body)) {
    const rawPayload = req.body.toString('utf8');
    try {
      return { rawPayload, parsedBody: JSON.parse(rawPayload) };
    } catch {
      throw new ValidationError('Invalid JSON payload in billing webhook');
    }
  }

  if (typeof req.body === 'string') {
    try {
      return { rawPayload: req.body, parsedBody: JSON.parse(req.body) };
    } catch {
      throw new ValidationError('Invalid JSON payload in billing webhook');
    }
  }

  if (req.body && typeof req.body === 'object') {
    return { rawPayload: JSON.stringify(req.body), parsedBody: req.body };
  }

  throw new ValidationError('Missing billing webhook payload');
}

/**
 * Inbound Sandbox Billing Webhook routes mounted under:
 *   /api/v1/webhooks/billing
 */
export function createBillingWebhookRouter(
  dbPools: DbPools,
  env: AppEnv,
  options?: BillingServiceOptions,
): Router {
  const router = Router();
  const service = new BillingService(dbPools, env, options);

  router.post(
    '/sandbox',
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const { rawPayload, parsedBody } = extractRawPayload(req);
        const signatureHeader = req.header(BILLING_SIGNATURE_HEADER);

        // 1. Verify HMAC-SHA256 signature & replay window before parsing/processing payload
        service.verifySignature(rawPayload, signatureHeader);

        // 2. Strictly validate payload schema
        const parsed = sandboxBillingWebhookBodySchema.safeParse(parsedBody);
        if (!parsed.success) {
          throw new ValidationError(
            'Invalid billing webhook payload',
            parsed.error.issues.map((issue) => ({
              location: 'body',
              path: issue.path.join('.'),
              message: issue.message,
            })),
          );
        }

        // 3. Idempotent tenant-scoped DB processing
        const result = await service.processSandboxWebhookEvent(
          parsed.data,
          req.requestId,
          req.ip ?? null,
        );

        res.status(200).json({
          ...result,
          requestId: req.requestId,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

/**
 * Tenant-scoped Billing & Subscription routes mounted under:
 *   /api/v1/organizations/:orgId/billing
 */
export function createOrgBillingRouter(
  dbPools: DbPools,
  env: AppEnv,
  options?: BillingServiceOptions,
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const service = new BillingService(dbPools, env, options);

  const requireOrgRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'org:read',
  });
  const requireOrgUpdate = createRequireTenantContextMiddleware(dbPools, {
    permission: 'org:update',
  });

  router.get(
    '/subscription',
    authenticate,
    requireOrgRead,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const subscription = await service.getOrganizationSubscription(req.tenant!);
        res.status(200).json({
          subscription,
          requestId: req.requestId,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/checkout-intent',
    authenticate,
    requireOrgUpdate,
    validateRequest({ body: sandboxCheckoutIntentBodySchema }),
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const body = req.body as SandboxCheckoutIntentBody;
        const intent = await service.createSandboxCheckoutIntent(req.tenant!, body);
        res.status(201).json({
          intent,
          requestId: req.requestId,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
