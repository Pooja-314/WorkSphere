import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import type { OrganizationRole } from '@worksphere/shared-types';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { hasOrgPermission } from '../../lib/rbac.js';
import { createAuthenticateMiddleware } from '../../middleware/authenticate.js';
import { createRequireTenantContextMiddleware } from '../../middleware/requireTenantContext.js';
import { validateRequest } from '../../middleware/validate.js';
import { tenantEventBus, type RealtimeEvent, type TenantEventBus } from './realtime.bus.js';

export type ActiveSseCloser = (reason?: string) => void;

export class RealtimeStreamRegistry {
  private readonly activeStreams = new Set<ActiveSseCloser>();

  public register(closeStream: ActiveSseCloser): () => void {
    this.activeStreams.add(closeStream);
    return () => {
      this.activeStreams.delete(closeStream);
    };
  }

  public get activeCount(): number {
    return this.activeStreams.size;
  }

  public closeAll(reason = 'SERVER_SHUTDOWN'): number {
    const closers = Array.from(this.activeStreams);
    this.activeStreams.clear();
    let closed = 0;
    for (const closeStream of closers) {
      try {
        closeStream(reason);
        closed += 1;
      } catch {
        // Never allow one failing stream closer to block closing remaining streams
      }
    }
    return closed;
  }
}

export const realtimeStreamRegistry = new RealtimeStreamRegistry();

export interface RealtimeRouterOptions {
  heartbeatMs?: number;
  revalidateMs?: number;
  enableRedisBridge?: boolean;
  streamRegistry?: RealtimeStreamRegistry;
}

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_REVALIDATE_MS = 30_000;

const ROLE_RANK: Record<OrganizationRole, number> = {
  OWNER: 4,
  PROJECT_MANAGER: 3,
  TEAM_MEMBER: 2,
  AUDITOR: 1,
};

interface ActiveMembershipRow {
  role: OrganizationRole;
  is_active: boolean;
}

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

async function verifyActiveStreamAuthorization(
  dbPools: DbPools,
  organizationId: string,
  userId: string,
  initialRole: OrganizationRole,
): Promise<boolean> {
  const row = await dbPools.appDb.withTransaction({ organizationId, userId }, async (client) => {
    const res = await client.query<ActiveMembershipRow>(
      `SELECT m.role, u.is_active
         FROM public.memberships m
         JOIN public.users u ON u.id = m.user_id
        WHERE m.organization_id = $1
          AND m.user_id = $2
        LIMIT 1`,
      [organizationId, userId],
    );
    return res.rows[0] ?? null;
  });

  if (!row || !row.is_active) {
    return false;
  }
  if (!hasOrgPermission(row.role, 'task:read')) {
    return false;
  }
  // Terminate active stream if user's role was downgraded after connecting
  if (ROLE_RANK[row.role] < ROLE_RANK[initialRole]) {
    return false;
  }
  return true;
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
  const revalidateMs = options.revalidateMs ?? DEFAULT_REVALIDATE_MS;
  const shouldEnableRedisBridge = options.enableRedisBridge ?? env.NODE_ENV !== 'test';
  const streamRegistry = options.streamRegistry ?? realtimeStreamRegistry;

  if (shouldEnableRedisBridge && env.REDIS_URL) {
    bus.enableRedisBridge(env.REDIS_URL);
  }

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
      const userId = tenant.userId;
      const initialRole = tenant.role;

      let unsubscribe: (() => void) | null = null;
      let unregisterStream: (() => void) | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let revalidateTimer: NodeJS.Timeout | null = null;
      let revalidating = false;
      let terminated = false;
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
        if (revalidateTimer) {
          clearInterval(revalidateTimer);
          revalidateTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        if (unregisterStream) {
          unregisterStream();
          unregisterStream = null;
        }
      };

      const terminateStream = (eventName: 'revoked' | 'shutdown', reason: string): void => {
        if (terminated || cleanedUp) {
          return;
        }
        terminated = true;
        cleanup();
        writeSseEvent(res, eventName, {
          organizationId,
          reason,
          timestamp: new Date().toISOString(),
        });
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      };

      const terminateRevokedStream = (): void => {
        terminateStream('revoked', 'AUTHORIZATION_REVOKED');
      };

      try {
        // Subscribe BEFORE flushing headers so capacity errors return clean JSON 503.
        const waiting: RealtimeEvent[] = [];
        let delivering = false;
        // Access is checked after each event arrives and before it is written, so someone
        // removed from the organization gets nothing more on a stream they left open.
        // Events that arrive together share one check.
        const deliverWaiting = async (): Promise<void> => {
          if (delivering) {
            return;
          }
          delivering = true;
          try {
            while (waiting.length > 0 && !terminated && !cleanedUp) {
              const batch = waiting.splice(0);
              const allowed = await verifyActiveStreamAuthorization(
                dbPools,
                organizationId,
                userId,
                initialRole,
              );
              if (!allowed) {
                terminateRevokedStream();
                return;
              }
              for (const event of batch) {
                if (!terminated && !cleanedUp) {
                  writeSseEvent(res, event.type, event, event.id);
                }
              }
            }
          } catch {
            // Fail closed on authorization verification errors
            terminateRevokedStream();
          } finally {
            delivering = false;
          }
        };
        const onEvent = (event: RealtimeEvent): void => {
          // Defense-in-depth tenant & termination assertion
          if (terminated || cleanedUp || event.organizationId !== organizationId) {
            return;
          }
          waiting.push(event);
          void deliverWaiting();
        };

        unsubscribe = bus.subscribe(organizationId, onEvent);
        unregisterStream = streamRegistry.register((reason = 'SERVER_SHUTDOWN') => {
          terminateStream('shutdown', reason);
        });

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        writeSseEvent(res, 'connected', {
          organizationId,
          userId,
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

        if (revalidateMs > 0) {
          revalidateTimer = setInterval(() => {
            if (cleanedUp || terminated || res.writableEnded || res.destroyed) {
              cleanup();
              return;
            }
            if (revalidating) {
              return;
            }
            revalidating = true;
            void verifyActiveStreamAuthorization(dbPools, organizationId, userId, initialRole)
              .then((stillAuthorized) => {
                if (!stillAuthorized) {
                  terminateRevokedStream();
                }
              })
              .catch(() => {
                // Fail closed on authorization verification errors
                terminateRevokedStream();
              })
              .finally(() => {
                revalidating = false;
              });
          }, revalidateMs);
          revalidateTimer.unref();
        }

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
