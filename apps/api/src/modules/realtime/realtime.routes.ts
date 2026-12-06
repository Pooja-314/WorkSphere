import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import { tenantEventBus, type RealtimeEvent, type TenantEventBus } from './realtime.bus.js';

export interface RealtimeRouterOptions {
  heartbeatMs?: number;
}

const DEFAULT_HEARTBEAT_MS = 25_000;

const publishTestEventBodySchema = z
  .object({
    type: z.string().trim().min(1).max(100),
    data: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

type PublishTestEventBody = z.infer<typeof publishTestEventBodySchema>;

function writeSseEvent(res: Response, eventName: string, payload: unknown, eventId?: string): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const lines: string[] = [];
  if (eventId) {
    lines.push(`id: ${eventId}`);
  }
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(payload)}`);
  res.write(`${lines.join('\n')}\n\n`);
}

/**
 * Tenant-scoped Real-Time Server-Sent Events (SSE) routes mounted under:
 *   /api/v1/organizations/:orgId/events
 */
export function createRealtimeRouter(
  dbPools: DbPools,
  env: AppEnv,
  bus: TenantEventBus = tenantEventBus,
  options: RealtimeRouterOptions = {},
): Router {
  const router = Router({ mergeParams: true });
  const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  const requireTaskRead = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:read',
  });
  const requireTaskWrite = createRequireTenantContextMiddleware(dbPools, {
    permission: 'task:write',
  });

  router.get(
    '/stream',
    authenticate,
    requireTaskRead,
    (req: Request, res: Response, next: NextFunction): void => {
      const tenant = req.tenant!;
      const organizationId = tenant.organizationId;

      let unsubscribe: (() => void) | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let cleanedUp = false;

      const cleanup = (): void => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      };

      try {
        // Subscribe BEFORE flushing headers so capacity errors return clean JSON 503.
        const onEvent = (event: RealtimeEvent): void => {
          // Defense-in-depth tenant assertion
          if (event.organizationId !== organizationId) {
            return;
          }
          writeSseEvent(res, event.type, event, event.id);
        };

        unsubscribe = bus.subscribe(organizationId, onEvent);

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        writeSseEvent(res, 'connected', {
          organizationId,
          userId: tenant.userId,
          requestId: req.requestId,
          timestamp: new Date().toISOString(),
        });

        heartbeatTimer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            cleanup();
            return;
          }
          res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
        }, heartbeatMs);
        heartbeatTimer.unref();

        req.on('close', cleanup);
        res.on('close', cleanup);
      } catch (error) {
        cleanup();
        next(error);
      }
    },
  );

  // Test-only helper endpoint for deterministic SSE integration verification
  if (env.NODE_ENV === 'test') {
    router.post(
      '/publish-test',
      authenticate,
      requireTaskWrite,
      validateRequest({ body: publishTestEventBodySchema }),
      (req: Request, res: Response): void => {
        const body = req.body as PublishTestEventBody;
        const event = bus.publish(req.tenant!.organizationId, {
          type: body.type,
          data: body.data,
        });
        res.status(202).json({
          published: true,
          event,
          requestId: req.requestId,
        });
      },
    );
  }

  return router;
}
