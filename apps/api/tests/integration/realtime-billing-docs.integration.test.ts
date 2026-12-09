import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';
import {
  createRealtimeRouter,
  RealtimeStreamRegistry,
} from '../../src/modules/realtime/realtime.routes.js';
import { createGracefulShutdown } from '../../src/server.js';
import {
  tenantEventBus,
  TenantEventBus,
  type RealtimeEvent,
} from '../../src/modules/realtime/realtime.bus.js';
import {
  BILLING_SIGNATURE_HEADER,
  signBillingWebhookPayload,
} from '../../src/modules/billing/billing.service.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
} as const;

const TEST_BILLING_SECRET = 'test-billing-webhook-signing-secret-32-bytes-min';

describe('Workstream B — A07 Realtime SSE, A08 Sandbox Billing & A13 OpenAPI Docs Integration Suite', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  const bus = tenantEventBus;
  const previousBillingSecret = process.env.WEBHOOK_SIGNING_SECRET;
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;
  let originalAlphaPlanTier: string | null = null;

  function tokenFor(userId: string): string {
    return signAccessToken({ userId, isPlatformAdmin: false }, env.JWT_ACCESS_SECRET, '15m').token;
  }

  beforeAll(async () => {
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error('REFUSED: Integration tests only target local 127.0.0.1:5432/worksphere');
      }
    }

    process.env.WEBHOOK_SIGNING_SECRET = TEST_BILLING_SECRET;
    dbPools = createDbPools(env);
    app = createApp({
      env,
      dbPools,
      logger,
    });

    // Capture Alpha's original plan_tier so we can restore it in afterAll
    originalAlphaPlanTier = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (client) => {
        const res = await client.query<{ plan_tier: string }>(
          `SELECT plan_tier FROM public.organizations WHERE id = $1`,
          [IDS.orgs.alpha],
        );
        return res.rows[0]?.plan_tier ?? null;
      },
    );
  });

  afterAll(async () => {
    if (previousBillingSecret === undefined) {
      delete process.env.WEBHOOK_SIGNING_SECRET;
    } else {
      process.env.WEBHOOK_SIGNING_SECRET = previousBillingSecret;
    }
    bus.clear();
    if (originalAlphaPlanTier) {
      await dbPools.appDb
        .withTenantTx(
          { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
          async (client) => {
            await client.query(
              `UPDATE public.organizations SET plan_tier = $2::public."PlanTier", updated_at = NOW() WHERE id = $1`,
              [IDS.orgs.alpha, originalAlphaPlanTier],
            );
          },
        )
        .catch(() => undefined);
    }
    await dbPools.closeAll();
  });

  describe('A07 — Tenant-Isolated Real-Time SSE Stream', () => {
    it('rejects unauthenticated (401) and cross-tenant (403) subscribers', async () => {
      await request(app).get(`/api/v1/organizations/${IDS.orgs.alpha}/events/stream`).expect(401);

      const betaOwnerTok = tokenFor(IDS.users.betaOwner);
      await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}/events/stream`)
        .set('Authorization', `Bearer ${betaOwnerTok}`)
        .expect(403);
    });

    it('streams live events to authorized tenant, isolates cross-tenant events, and cleans up on close', async () => {
      const alphaOwnerTok = tokenFor(IDS.users.alphaOwner);
      const server = await new Promise<http.Server>((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      });

      try {
        const { port } = server.address() as AddressInfo;
        const receivedChunks: string[] = [];

        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            req.destroy();
            reject(new Error('Timed out waiting for SSE events'));
          }, 5_000);

          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              path: `/api/v1/organizations/${IDS.orgs.alpha}/events/stream`,
              method: 'GET',
              headers: {
                Authorization: `Bearer ${alphaOwnerTok}`,
                Accept: 'text/event-stream',
              },
            },
            (res) => {
              expect(res.statusCode).toBe(200);
              expect(res.headers['content-type']).toContain('text/event-stream');

              let published = false;
              res.setEncoding('utf8');
              res.on('data', (chunk: string) => {
                receivedChunks.push(chunk);
                const full = receivedChunks.join('');

                if (!published && full.includes('event: connected')) {
                  published = true;
                  // 1. Publish a cross-tenant event to Org Beta — MUST NEVER appear on Alpha stream
                  bus.publish(IDS.orgs.beta, {
                    type: 'task.updated',
                    data: { secret: 'beta-only-payload' },
                  });
                  // 2. Publish an Org Alpha event via the test publish endpoint
                  void request(app)
                    .post(`/api/v1/organizations/${IDS.orgs.alpha}/events/publish-test`)
                    .set('Authorization', `Bearer ${alphaOwnerTok}`)
                    .send({
                      type: 'task.created',
                      data: { taskId: 'alpha-task-001', title: 'Live SSE Test' },
                    })
                    .expect(202)
                    .catch((err) => {
                      clearTimeout(timeout);
                      res.destroy();
                      req.destroy();
                      reject(err);
                    });
                }

                if (full.includes('alpha-task-001')) {
                  clearTimeout(timeout);
                  res.destroy();
                  req.destroy();
                  resolve();
                }
              });
            },
          );

          req.on('error', (err) => {
            // ECONNRESET is expected when we intentionally destroy the SSE client request
            if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
              clearTimeout(timeout);
              reject(err);
            }
          });
          req.end();
        });

        const transcript = receivedChunks.join('');
        expect(transcript).toContain('event: connected');
        expect(transcript).toContain('requestId');
        expect(transcript).toContain('event: task.created');
        expect(transcript).toContain('alpha-task-001');
        expect(transcript).not.toContain('beta-only-payload');

        // Give the server socket a brief tick to fire its close listener
        await new Promise((r) => setTimeout(r, 100));
        expect(bus.listenerCount(IDS.orgs.alpha)).toBe(0);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('fans out events cross-process via Redis Pub/Sub, suppresses duplicate eventIds, and enforces tenant isolation', async () => {
      const subscriberBus = new TenantEventBus({ redisUrl: env.REDIS_URL });
      const publisherBus = new TenantEventBus({ redisUrl: env.REDIS_URL });

      try {
        await Promise.all([
          subscriberBus.waitUntilRedisReady(5_000),
          publisherBus.waitUntilRedisReady(5_000),
        ]);

        const alphaEvents: RealtimeEvent[] = [];
        const betaEvents: RealtimeEvent[] = [];

        const unsubAlpha = subscriberBus.subscribe(IDS.orgs.alpha, (evt) => {
          alphaEvents.push(evt);
        });
        const unsubBeta = subscriberBus.subscribe(IDS.orgs.beta, (evt) => {
          betaEvents.push(evt);
        });

        try {
          const sharedEventId = randomUUID();
          // Publish from a separate TenantEventBus instance (simulating another API/worker process)
          publisherBus.publish(IDS.orgs.alpha, {
            id: sharedEventId,
            type: 'task.assigned',
            data: { entityType: 'task', entityId: 'task-cross-process-1' },
          });

          // Wait for Redis Pub/Sub delivery to subscriberBus
          const deadline = Date.now() + 5_000;
          while (alphaEvents.length === 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
          }

          expect(alphaEvents).toHaveLength(1);
          expect(alphaEvents[0]?.id).toBe(sharedEventId);
          expect(alphaEvents[0]?.organizationId).toBe(IDS.orgs.alpha);
          expect(alphaEvents[0]?.type).toBe('task.assigned');
          expect(betaEvents).toHaveLength(0);

          // Publish a second event with the exact same eventId from a fresh publisher bus
          const duplicatePublisherBus = new TenantEventBus({ redisUrl: env.REDIS_URL });
          try {
            await duplicatePublisherBus.waitUntilRedisReady(5_000);
            duplicatePublisherBus.publish(IDS.orgs.alpha, {
              id: sharedEventId,
              type: 'task.assigned',
              data: { entityType: 'task', entityId: 'task-cross-process-1' },
            });
            await new Promise((r) => setTimeout(r, 250));
          } finally {
            await duplicatePublisherBus.close();
          }

          // Duplicate eventId MUST be suppressed by bounded dedup cache
          expect(alphaEvents).toHaveLength(1);
          expect(betaEvents).toHaveLength(0);
        } finally {
          unsubAlpha();
          unsubBeta();
        }
      } finally {
        await Promise.all([subscriberBus.close(), publisherBus.close()]);
      }
    });

    it('terminates active SSE stream on mid-stream membership revocation and role downgrade, while keeping valid members connected', async () => {
      const isolatedBus = new TenantEventBus();
      const revocationApp = createApp({
        env,
        dbPools,
        logger: createLogger('silent', 'test'),
        mountApiRoutes: (apiV1Router) => {
          apiV1Router.use(
            '/test-realtime/:orgId/events',
            createRealtimeRouter(dbPools, env, isolatedBus, {
              heartbeatMs: 5_000,
              revalidateMs: 80,
              enableRedisBridge: false,
            }),
          );
        },
      });

      const revServer = revocationApp.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => revServer.once('listening', resolve));
      const revAddr = revServer.address() as AddressInfo;
      const revBaseUrl = `http://127.0.0.1:${revAddr.port}`;

      const tempEmail = `sse.revoke.${randomUUID().slice(0, 8)}@worksphere.local`;
      const tempPassword = 'SseRevokeTestPassword!123';
      let tempUserId: string | null = null;
      const ownerToken = tokenFor(IDS.users.alphaOwner);

      try {
        // Register a temporary user via the real Auth API
        const regRes = await request(revocationApp)
          .post('/api/v1/auth/register')
          .send({
            email: tempEmail,
            password: tempPassword,
            fullName: 'SSE Revoke Test User',
          })
          .expect(201);
        tempUserId = (regRes.body as { user: { id: string } }).user.id;

        // Add temp user as PROJECT_MANAGER in Acme Alpha under worksphere_app RLS
        await dbPools.appDb.withTransaction(
          { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
          async (client) => {
            await client.query(
              `INSERT INTO public.memberships (id, organization_id, user_id, role, updated_at)
               VALUES ($1, $2, $3, 'PROJECT_MANAGER', now())`,
              [randomUUID(), IDS.orgs.alpha, tempUserId],
            );
          },
        );

        const tempToken = tokenFor(tempUserId);

        // 1. Role downgrade during active stream (PROJECT_MANAGER -> TEAM_MEMBER)
        const downgradeController = new AbortController();
        const downgradeRes = await fetch(
          `${revBaseUrl}/api/v1/test-realtime/${IDS.orgs.alpha}/events/stream`,
          {
            headers: { Authorization: `Bearer ${tempToken}` },
            signal: downgradeController.signal,
          },
        );
        expect(downgradeRes.status).toBe(200);

        const downgradeReader = downgradeRes.body!.getReader();
        const decoder = new TextDecoder();
        let downgradeChunks = '';
        const firstRead = await downgradeReader.read();
        downgradeChunks += decoder.decode(firstRead.value, { stream: true });
        expect(downgradeChunks).toContain('event: connected');

        // Also open a valid OWNER stream to confirm valid membership stays connected
        const validController = new AbortController();
        const validRes = await fetch(
          `${revBaseUrl}/api/v1/test-realtime/${IDS.orgs.alpha}/events/stream`,
          {
            headers: { Authorization: `Bearer ${ownerToken}` },
            signal: validController.signal,
          },
        );
        expect(validRes.status).toBe(200);
        const validReader = validRes.body!.getReader();
        let validChunks = decoder.decode((await validReader.read()).value, { stream: true });
        expect(validChunks).toContain('event: connected');

        // Downgrade temp user role via real Members API
        await request(revocationApp)
          .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${tempUserId}`)
          .set('Authorization', `Bearer ${ownerToken}`)
          .send({ role: 'TEAM_MEMBER' })
          .expect(200);

        // Wait for stream to terminate on revalidation tick
        while (true) {
          const next = await downgradeReader.read();
          if (next.done) break;
          downgradeChunks += decoder.decode(next.value, { stream: true });
        }
        expect(downgradeChunks).toContain('event: revoked');

        // Publish event AFTER downgrade — revoked stream gets nothing, valid OWNER stream receives it
        isolatedBus.publish(IDS.orgs.alpha, {
          type: 'task.updated',
          data: { marker: 'post-downgrade-event' },
        });
        const validAfterDowngrade = await validReader.read();
        validChunks += decoder.decode(validAfterDowngrade.value, { stream: true });
        expect(validChunks).toContain('post-downgrade-event');
        expect(downgradeChunks).not.toContain('post-downgrade-event');
        validController.abort();
        await validReader.cancel().catch(() => undefined);

        // 2. Membership revocation during active stream
        const revokeRes = await fetch(
          `${revBaseUrl}/api/v1/test-realtime/${IDS.orgs.alpha}/events/stream`,
          { headers: { Authorization: `Bearer ${tempToken}` } },
        );
        expect(revokeRes.status).toBe(200);
        const revokeReader = revokeRes.body!.getReader();
        let revokeChunks = decoder.decode((await revokeReader.read()).value, { stream: true });
        expect(revokeChunks).toContain('event: connected');

        // Remove temp user membership via real Members API
        await request(revocationApp)
          .delete(`/api/v1/organizations/${IDS.orgs.alpha}/members/${tempUserId}`)
          .set('Authorization', `Bearer ${ownerToken}`)
          .expect(200);

        while (true) {
          const next = await revokeReader.read();
          if (next.done) break;
          revokeChunks += decoder.decode(next.value, { stream: true });
        }
        expect(revokeChunks).toContain('event: revoked');

        isolatedBus.publish(IDS.orgs.alpha, {
          type: 'task.updated',
          data: { marker: 'post-revoke-event' },
        });
        expect(revokeChunks).not.toContain('post-revoke-event');
        expect(isolatedBus.listenerCount(IDS.orgs.alpha)).toBe(0);
      } finally {
        if (tempUserId) {
          await dbPools.appDb
            .withTransaction(
              { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
              async (client) => {
                await client.query(
                  `DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2`,
                  [IDS.orgs.alpha, tempUserId],
                );
              },
            )
            .catch(() => undefined);
          await dbPools.appDb
            .withTransaction({ userId: tempUserId }, async (client) => {
              await client.query(`DELETE FROM public.refresh_tokens WHERE user_id = $1`, [
                tempUserId,
              ]);
              await client.query(`UPDATE public.users SET is_active = false WHERE id = $1`, [
                tempUserId,
              ]);
            })
            .catch(() => undefined);
        }
        await isolatedBus.close();
        revServer.closeAllConnections?.();
        await new Promise<void>((resolve) => revServer.close(() => resolve()));
      }
    });

    it('terminates active SSE connections with a shutdown event during graceful SIGTERM shutdown without waiting for force timeout', async () => {
      const isolatedBus = new TenantEventBus();
      const isolatedRegistry = new RealtimeStreamRegistry();
      const shutdownApp = createApp({
        env,
        dbPools,
        logger: createLogger('silent', 'test'),
        mountApiRoutes: (apiV1Router) => {
          apiV1Router.use(
            '/test-shutdown/:orgId/events',
            createRealtimeRouter(dbPools, env, isolatedBus, {
              heartbeatMs: 5_000,
              revalidateMs: 5_000,
              enableRedisBridge: false,
              streamRegistry: isolatedRegistry,
            }),
          );
        },
      });

      const shutdownServer = shutdownApp.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => shutdownServer.once('listening', resolve));
      const addr = shutdownServer.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const ownerToken = tokenFor(IDS.users.alphaOwner);

      let dbClosed = false;
      const exitCodes: number[] = [];

      const sseRes = await fetch(
        `${baseUrl}/api/v1/test-shutdown/${IDS.orgs.alpha}/events/stream`,
        {
          headers: { Authorization: `Bearer ${ownerToken}` },
        },
      );
      expect(sseRes.status).toBe(200);

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let chunks = decoder.decode((await reader.read()).value, { stream: true });
      expect(chunks).toContain('event: connected');
      expect(isolatedRegistry.activeCount).toBe(1);
      expect(isolatedBus.listenerCount(IDS.orgs.alpha)).toBe(1);

      const shutdown = createGracefulShutdown({
        server: shutdownServer,
        streamRegistry: isolatedRegistry,
        eventBus: isolatedBus,
        dbPools: {
          closeAll: async () => {
            dbClosed = true;
          },
        },
        logger: createLogger('silent', 'test'),
        exit: (code) => {
          exitCodes.push(code);
        },
        timeoutMs: 5_000,
      });

      // Trigger SIGTERM and duplicate SIGINT concurrently
      const shutdownDone = Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

      while (true) {
        const next = await reader.read();
        if (next.done) break;
        chunks += decoder.decode(next.value, { stream: true });
      }

      await shutdownDone;

      expect(chunks).toContain('event: shutdown');
      expect(chunks).toContain('SERVER_SHUTDOWN');
      expect(isolatedRegistry.activeCount).toBe(0);
      expect(isolatedBus.listenerCount(IDS.orgs.alpha)).toBe(0);
      expect(dbClosed).toBe(true);
      expect(exitCodes).toEqual([0]);
    });
  });

  describe('A08 — Sandbox Billing & Signed Inbound Webhooks', () => {
    it('rejects missing, invalid, and expired HMAC signatures with 401', async () => {
      const payload = {
        eventId: `evt_invalid_${randomUUID()}`,
        type: 'subscription.upgraded',
        organizationId: IDS.orgs.alpha,
        planTier: 'PRO',
        timestamp: new Date().toISOString(),
      };
      const raw = JSON.stringify(payload);

      // Missing signature
      const missingRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .send(raw)
        .expect(401);
      expect(missingRes.body.error.code).toBe('MISSING_WEBHOOK_SIGNATURE');

      // Wrong secret signature
      const badSig = signBillingWebhookPayload(raw, 'wrong-secret-key-for-negative-test');
      const invalidRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, badSig)
        .send(raw)
        .expect(401);
      expect(invalidRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      // Expired timestamp (outside 300s replay window)
      const staleTs = Math.floor(Date.now() / 1000) - 600;
      const expiredSig = signBillingWebhookPayload(raw, TEST_BILLING_SECRET, staleTs);
      const expiredRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, expiredSig)
        .send(raw)
        .expect(401);
      expect(expiredRes.body.error.code).toBe('WEBHOOK_SIGNATURE_EXPIRED');
    });

    it('processes valid signed webhook once, persists webhook_events & audit_logs, and handles duplicate delivery idempotently', async () => {
      const eventId = `evt_sbx_${randomUUID()}`;
      const payload = {
        eventId,
        type: 'subscription.upgraded' as const,
        organizationId: IDS.orgs.alpha,
        planTier: 'PRO' as const,
        timestamp: new Date().toISOString(),
      };
      const raw = JSON.stringify(payload);
      const validSig = signBillingWebhookPayload(raw, TEST_BILLING_SECRET);

      // First delivery — processes and upgrades org to PRO
      const firstRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, validSig)
        .send(raw)
        .expect(200);

      expect(firstRes.body.duplicate).toBe(false);
      expect(firstRes.body.processed).toBe(true);
      expect(firstRes.body.status).toBe('PROCESSED');
      expect(firstRes.body.planTier).toBe('PRO');
      expect(firstRes.body.webhookEventId).toBeTruthy();

      // Second (duplicate) delivery — returns 200 idempotently without double-processing
      const freshSig = signBillingWebhookPayload(raw, TEST_BILLING_SECRET);
      const dupRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, freshSig)
        .send(raw)
        .expect(200);

      expect(dupRes.body.duplicate).toBe(true);
      expect(dupRes.body.processed).toBe(false);
      expect(dupRes.body.status).toBe('PROCESSED');
      expect(dupRes.body.webhookEventId).toBe(firstRes.body.webhookEventId);

      // Verify exactly one BILLING_PLAN_UPDATED audit log exists for this externalEventId
      const auditCount = await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          const res = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM public.audit_logs
             WHERE action = 'BILLING_PLAN_UPDATED'
               AND metadata->>'externalEventId' = $1`,
            [eventId],
          );
          return Number.parseInt(res.rows[0]?.count ?? '0', 10);
        },
      );
      expect(auditCount).toBe(1);

      // Verify GET /organizations/:orgId/billing/subscription reflects updated plan & webhook history
      const alphaOwnerTok = tokenFor(IDS.users.alphaOwner);
      const subRes = await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}/billing/subscription`)
        .set('Authorization', `Bearer ${alphaOwnerTok}`)
        .expect(200);

      expect(subRes.body.subscription.planTier).toBe('PRO');
      const recordedEvent = (
        subRes.body.subscription.recentWebhookEvents as Array<{
          externalEventId: string;
          status: string;
        }>
      ).find((e) => e.externalEventId === eventId);
      expect(recordedEvent).toBeDefined();
      expect(recordedEvent?.status).toBe('PROCESSED');

      // Cross-tenant user cannot read Alpha's billing subscription
      const betaOwnerTok = tokenFor(IDS.users.betaOwner);
      await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}/billing/subscription`)
        .set('Authorization', `Bearer ${betaOwnerTok}`)
        .expect(403);

      // Checkout intent: OWNER allowed (201), TEAM_MEMBER denied (403)
      const intentRes = await request(app)
        .post(`/api/v1/organizations/${IDS.orgs.alpha}/billing/checkout-intent`)
        .set('Authorization', `Bearer ${alphaOwnerTok}`)
        .send({ targetPlanTier: 'ENTERPRISE' })
        .expect(201);
      expect(intentRes.body.intent.targetPlanTier).toBe('ENTERPRISE');

      const alphaMemberTok = tokenFor(IDS.users.alphaMember);
      await request(app)
        .post(`/api/v1/organizations/${IDS.orgs.alpha}/billing/checkout-intent`)
        .set('Authorization', `Bearer ${alphaMemberTok}`)
        .send({ targetPlanTier: 'ENTERPRISE' })
        .expect(403);
    });

    it('verifies HMAC strictly over raw HTTP bytes for pretty-printed JSON and rejects single-byte tampering', async () => {
      const eventId = `evt_raw_${randomUUID()}`;
      const payload = {
        eventId,
        type: 'subscription.upgraded' as const,
        organizationId: IDS.orgs.alpha,
        planTier: 'PRO' as const,
        timestamp: new Date().toISOString(),
      };
      // Pretty-printed JSON differs from JSON.stringify(req.body)
      const prettyRaw = JSON.stringify(payload, null, 2);
      const sigForRawBytes = signBillingWebhookPayload(prettyRaw, TEST_BILLING_SECRET);

      // 1. Valid signature over exact pretty-printed raw bytes MUST succeed (200)
      const okRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, sigForRawBytes)
        .send(prettyRaw)
        .expect(200);
      expect(okRes.body.processed).toBe(true);
      expect(okRes.body.duplicate).toBe(false);

      // 2. Same semantic JSON with 1-byte whitespace tamper MUST fail signature verification (401)
      const tamperedRaw = `${prettyRaw} `;
      const tamperedRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, sigForRawBytes)
        .send(tamperedRaw)
        .expect(401);
      expect(tamperedRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      // 3. Re-sending the exact original raw bytes with a fresh valid signature is idempotent (duplicate=true)
      const replaySig = signBillingWebhookPayload(prettyRaw, TEST_BILLING_SECRET);
      const dupRes = await request(app)
        .post('/api/v1/webhooks/billing/sandbox')
        .set('Content-Type', 'application/json')
        .set(BILLING_SIGNATURE_HEADER, replaySig)
        .send(prettyRaw)
        .expect(200);
      expect(dupRes.body.duplicate).toBe(true);
      expect(dupRes.body.processed).toBe(false);
    });
  });

  describe('A13 — OpenAPI 3.1 Specification & Swagger UI Docs Routes', () => {
    it('serves OpenAPI 3.1 YAML at GET /api/v1/openapi.yaml and Swagger UI HTML at GET /api/v1/docs', async () => {
      const specRes = await request(app).get('/api/v1/openapi.yaml').expect(200);
      expect(specRes.headers['content-type']).toContain('application/yaml');
      expect(specRes.text).toContain('openapi: 3.1.0');
      expect(specRes.text).toContain('/api/v1/organizations/{orgId}/events/stream');
      expect(specRes.text).toContain('/api/v1/webhooks/billing/sandbox');

      const docsRes = await request(app).get('/api/v1/docs').expect(200);
      expect(docsRes.headers['content-type']).toContain('text/html');
      expect(docsRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(docsRes.text).toContain('SwaggerUIBundle');
      expect(docsRes.text).toContain('/api/v1/openapi.yaml');
    });
  });
});
