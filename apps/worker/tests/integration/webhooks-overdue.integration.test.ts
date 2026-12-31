import '../../../../tests/support/integration.js';
import http from 'node:http';
import crypto from 'node:crypto';
import { parseWorkerEnv } from '../../src/config/env.js';
import { createWorkerLogger } from '../../src/lib/logger.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import { createWorkerQueues, type WorkerQueues } from '../../src/queues/bullmq.js';
import { OutboxRelay } from '../../src/outbox/outbox.relay.js';
import {
  isPrivateOrReservedIp,
  SsrfBlockedError,
  validateAndResolveWebhookUrl,
} from '../../src/webhooks/ssrfGuard.js';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  parseWebhookEncryptionKeyring,
  verifyWebhookSignature,
} from '../../src/webhooks/webhookCrypto.js';
import { sendSignedWebhookRequest } from '../../src/webhooks/webhook.http.js';
import {
  createWebhookWorker,
  resolveWorkerWebhookKeyring,
  WebhookProcessor,
} from '../../src/webhooks/webhook.processor.js';
import { OverdueTaskScanner } from '../../src/webhooks/overdue.scanner.js';

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
  },
} as const;

const TEST_KEY_V1 = 'worker_test_webhook_encryption_key_v1_at_least_32_characters_long';

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Phase 4 Batch 4D — Worker Outbound Webhooks, SSRF, Retries & Overdue Scanner Suite', () => {
  const queuePrefix = `ws_t4d_${crypto.randomBytes(4).toString('hex')}`;
  const env = parseWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BULLMQ_QUEUE_PREFIX: queuePrefix,
    WEBHOOK_ENCRYPTION_KEYS: `1:${TEST_KEY_V1}`,
    WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION: '1',
    WEBHOOK_DELIVERY_TIMEOUT_MS: '2000',
    WEBHOOK_MAX_ATTEMPTS: '3',
    WEBHOOK_BACKOFF_BASE_MS: '150',
  });
  const keyring = parseWebhookEncryptionKeyring(`1:${TEST_KEY_V1}`, 1);
  const logger = createWorkerLogger('silent', 'test');

  let db: WorkerDbClient;
  let queues: WorkerQueues;
  let server: http.Server;
  let serverPort = 0;

  interface CapturedRequest {
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }
  let capturedRequests: CapturedRequest[] = [];
  let nextResponseStatus = 200;
  let nextRedirectLocation: string | null = null;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    db = new WorkerDbClient(env.DATABASE_URL);
    queues = createWorkerQueues(env.REDIS_URL, queuePrefix);

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedRequests.push({
          url: req.url ?? '/',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (req.url === '/slow-loris') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/plain');
          let sent = 0;
          const trickle = setInterval(() => {
            if (res.writableEnded || res.destroyed || sent >= 15) {
              clearInterval(trickle);
              if (!res.writableEnded) res.end();
              return;
            }
            res.write('x');
            sent += 1;
          }, 80);
          res.on('close', () => clearInterval(trickle));
          return;
        }
        if (nextRedirectLocation) {
          res.statusCode = 302;
          res.setHeader('Location', nextRedirectLocation);
          res.end('redirect');
          return;
        }
        res.statusCode = nextResponseStatus;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ received: true }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        serverPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  beforeEach(() => {
    capturedRequests = [];
    nextResponseStatus = 200;
    nextRedirectLocation = null;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await queues.close();
    await db.close();
  });

  it('blocks private, loopback, metadata, IPv4-mapped IPv6, and DNS-rebound internal IPs', async () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);

    // Default SSRF guard blocks localhost & private DNS resolutions
    await expect(validateAndResolveWebhookUrl('http://127.0.0.1:8080/hook')).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
    await expect(
      validateAndResolveWebhookUrl('https://evil.example.com/hook', {
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      validateAndResolveWebhookUrl('https://dual.example.com/hook', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.8', family: 4 },
        ],
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it('pins hostname DNS lookups under Node 22 options.all, enforces hard wall-clock deadline, and aligns dev keyring fallback', async () => {
    // 1. Hostname-based request triggers Node 20+/22 custom lookup(hostname, { all: true }, cb)
    const hostPath = `/pinned-host-${crypto.randomBytes(3).toString('hex')}`;
    const hostRes = await sendSignedWebhookRequest({
      url: `http://hooks.worksphere.test:${serverPort}${hostPath}`,
      body: JSON.stringify({ pinned: true }),
      headers: { 'X-WorkSphere-Event': 'task.created' },
      beforeSend: async () => undefined,
      timeoutMs: 2000,
      ssrfOptions: {
        allowLoopbackForTest: true,
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    });
    expect(hostRes.statusCode).toBe(200);
    expect(hostRes.resolvedAddress).toBe('127.0.0.1');
    const hostReq = capturedRequests.find((r) => r.url === hostPath);
    expect(hostReq?.headers.host).toBe(`hooks.worksphere.test:${serverPort}`);

    // A lookup that fails is retried, unlike an address that is not allowed
    const failedLookup = await sendSignedWebhookRequest({
      url: 'http://hooks.worksphere.test/',
      body: '{}',
      headers: { 'X-WorkSphere-Event': 'task.created' },
      beforeSend: async () => undefined,
      timeoutMs: 2000,
      ssrfOptions: { lookup: async () => Promise.reject(new Error('EAI_AGAIN')) },
    }).catch((err: unknown) => err);
    expect(failedLookup).toBeInstanceOf(Error);
    expect(failedLookup).not.toBeInstanceOf(SsrfBlockedError);

    // 2. Hard wall-clock deadline aborts slow-loris receiver trickling bytes faster than idle timeout
    const startedAt = Date.now();
    await expect(
      sendSignedWebhookRequest({
        url: `http://hooks.worksphere.test:${serverPort}/slow-loris`,
        body: JSON.stringify({ slow: true }),
        headers: { 'X-WorkSphere-Event': 'task.created' },
        beforeSend: async () => undefined,
        timeoutMs: 300,
        ssrfOptions: {
          allowLoopbackForTest: true,
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
        },
      }),
    ).rejects.toThrow(/exceeded deadline/i);
    expect(Date.now() - startedAt).toBeLessThan(1200);

    // 3. Aligned local dev keyring fallback decrypts API-encrypted secrets; production still fails closed
    const devEnv = parseWorkerEnv({
      ...process.env,
      NODE_ENV: 'development',
      WEBHOOK_ENCRYPTION_KEYS: undefined,
    });
    const workerFallbackKeyring = resolveWorkerWebhookKeyring(devEnv);
    const sharedDevKey = crypto
      .createHash('sha256')
      .update('worksphere-local-dev-webhook-keyring-v1')
      .digest('hex');
    const apiEquivalentKeyring = parseWebhookEncryptionKeyring(`1:${sharedDevKey}`, 1, {
      allowPlaceholders: true,
    });
    const endpointId = crypto.randomUUID();
    const { ciphertext, keyVersion } = encryptWebhookSecret(
      'whsec_dev_roundtrip_secret',
      IDS.orgs.alpha,
      endpointId,
      apiEquivalentKeyring,
    );
    expect(
      decryptWebhookSecret(
        ciphertext,
        keyVersion,
        IDS.orgs.alpha,
        endpointId,
        workerFallbackKeyring,
      ),
    ).toBe('whsec_dev_roundtrip_secret');

    expect(() =>
      parseWorkerEnv({
        ...process.env,
        NODE_ENV: 'production',
        WEBHOOK_ENCRYPTION_KEYS: undefined,
      }),
    ).toThrow(/WEBHOOK_ENCRYPTION_KEYS is required when NODE_ENV=production/);
  });

  it('delivers signed HMAC-SHA256 webhooks end-to-end, blocks redirects, retries to DLQ, and recovers via manual replay', async () => {
    const signingSecret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
    const endpointId = crypto.randomUUID();
    const { ciphertext, keyVersion } = encryptWebhookSecret(
      signingSecret,
      IDS.orgs.alpha,
      endpointId,
      keyring,
    );

    const targetPath = `/hook-${crypto.randomBytes(4).toString('hex')}`;
    await db.withTenantTx(IDS.orgs.alpha, async (c) => {
      await c.query(
        `INSERT INTO public.webhook_endpoints (
           id, organization_id, name, url, subscribed_events,
           secret_ciphertext, secret_key_version, secret_prefix, authorized_by_id, is_active, updated_at
         )
         VALUES ($1, $2, 'Worker E2E Hook', $3, ARRAY['task.created'], $4, $5, $6, $7, true, now())`,
        [
          endpointId,
          IDS.orgs.alpha,
          `http://127.0.0.1:${serverPort}${targetPath}`,
          ciphertext,
          keyVersion,
          signingSecret.slice(0, 14),
          IDS.users.alphaOwner,
        ],
      );
    });

    const processor = new WebhookProcessor(
      db,
      queues,
      {
        keyring,
        timeoutMs: env.WEBHOOK_DELIVERY_TIMEOUT_MS,
        maxAttempts: 3,
        backoffBaseMs: 100,
        ssrfOptions: { allowLoopbackForTest: true },
      },
      logger,
    );
    const worker = createWebhookWorker({
      redisUrl: env.REDIS_URL,
      queuePrefix,
      processor,
      logger,
    });
    const relay = new OutboxRelay(
      db,
      queues,
      {
        pollIntervalMs: 100,
        orgDiscoveryLimit: 50,
        batchSize: 25,
        maxAttempts: 5,
      },
      logger,
    );

    const drainRelay = async () => {
      for (let i = 0; i < 10; i++) {
        const stats = await relay.runOnce();
        if (stats.claimed === 0) break;
      }
    };

    try {
      // 1. Happy path signed delivery via OutboxRelay -> webhooks queue -> HTTP receiver
      const okEventId = crypto.randomUUID();
      await db.withTenantTx(IDS.orgs.alpha, async (c) => {
        await c.query(
          `INSERT INTO public.outbox_events (
             id, organization_id, event_type, aggregate_type, aggregate_id,
             payload, correlation_id, idempotency_key, status, attempts
           )
           VALUES ($1, $2, 'task.created', 'task', $3, $4::jsonb, 'corr-4d-ok', $5, 'PENDING', 0)`,
          [
            okEventId,
            IDS.orgs.alpha,
            crypto.randomUUID(),
            JSON.stringify({ organizationId: IDS.orgs.alpha, title: 'Signed Webhook Task' }),
            `t4d.ok:${okEventId}`,
          ],
        );
      });

      await drainRelay();

      await waitForCondition(async () => {
        const res = await db.withTenantTx(IDS.orgs.alpha, (c) =>
          c.query<{ status: string; http_status: number; attempts: number }>(
            `SELECT status, http_status, attempts FROM public.webhook_deliveries
             WHERE organization_id = $1 AND webhook_endpoint_id = $2 AND event_id = $3`,
            [IDS.orgs.alpha, endpointId, okEventId],
          ),
        );
        return res.rows[0]?.status === 'DELIVERED';
      });

      const matchingReqs = capturedRequests.filter((r) => {
        if (r.url !== targetPath) return false;
        try {
          const parsed = JSON.parse(r.body) as { id?: string };
          return parsed.id === okEventId;
        } catch {
          return false;
        }
      });
      expect(matchingReqs.length).toBe(1);
      const deliveredReq = matchingReqs[0]!;
      const sigHeader = String(deliveredReq.headers['x-worksphere-signature'] ?? '');
      expect(deliveredReq.headers['x-worksphere-event']).toBe('task.created');
      expect(verifyWebhookSignature(signingSecret, deliveredReq.body, sigHeader)).toBe(true);

      // 2. Retries -> DEAD_LETTER on persistent 503, then manual replay -> DELIVERED
      nextResponseStatus = 503;
      const failEventId = crypto.randomUUID();
      await db.withTenantTx(IDS.orgs.alpha, async (c) => {
        await c.query(
          `INSERT INTO public.outbox_events (
             id, organization_id, event_type, aggregate_type, aggregate_id,
             payload, correlation_id, idempotency_key, status, attempts
           )
           VALUES ($1, $2, 'task.created', 'task', $3, $4::jsonb, 'corr-4d-fail', $5, 'PENDING', 0)`,
          [
            failEventId,
            IDS.orgs.alpha,
            crypto.randomUUID(),
            JSON.stringify({ organizationId: IDS.orgs.alpha, title: 'Retry Then Replay Task' }),
            `t4d.fail:${failEventId}`,
          ],
        );
      });

      await relay.runOnce();

      let deadLetterDeliveryId = '';
      await waitForCondition(async () => {
        const res = await db.withTenantTx(IDS.orgs.alpha, (c) =>
          c.query<{ id: string; status: string; attempts: number; replay_count: number }>(
            `SELECT id, status, attempts, replay_count FROM public.webhook_deliveries
             WHERE organization_id = $1 AND webhook_endpoint_id = $2 AND event_id = $3`,
            [IDS.orgs.alpha, endpointId, failEventId],
          ),
        );
        if (res.rows[0]?.status === 'DEAD_LETTER') {
          deadLetterDeliveryId = res.rows[0].id;
          return true;
        }
        return false;
      }, 15_000);

      const dlState = await db.withTenantTx(IDS.orgs.alpha, (c) =>
        c.query<{ status: string; attempts: number; replay_count: number }>(
          `SELECT status, attempts, replay_count FROM public.webhook_deliveries WHERE id = $1`,
          [deadLetterDeliveryId],
        ),
      );
      expect(dlState.rows[0]).toEqual({
        status: 'DEAD_LETTER',
        attempts: 3,
        replay_count: 0,
      });

      // Receiver recovers; perform transactional manual replay (PENDING + outbox row)
      nextResponseStatus = 200;
      await db.withTenantTx(IDS.orgs.alpha, async (c) => {
        await c.query(
          `UPDATE public.webhook_deliveries
           SET status = 'PENDING', replay_count = replay_count + 1, last_replayed_at = now(), updated_at = now()
           WHERE id = $1`,
          [deadLetterDeliveryId],
        );
        await c.query(
          `INSERT INTO public.outbox_events (
             organization_id, event_type, aggregate_type, aggregate_id,
             payload, correlation_id, idempotency_key, status, attempts
           )
           VALUES ($1, 'webhook.delivery_replayed', 'webhook_delivery', $2, $3::jsonb, 'corr-replay', $4, 'PENDING', 0)`,
          [
            IDS.orgs.alpha,
            deadLetterDeliveryId,
            JSON.stringify({
              organizationId: IDS.orgs.alpha,
              deliveryId: deadLetterDeliveryId,
              webhookEndpointId: endpointId,
              replayCount: 1,
            }),
            `webhook.delivery_replayed:${deadLetterDeliveryId}:r1`,
          ],
        );
      });

      await relay.runOnce();

      await waitForCondition(async () => {
        const res = await db.withTenantTx(IDS.orgs.alpha, (c) =>
          c.query<{ status: string; attempts: number; replay_count: number }>(
            `SELECT status, attempts, replay_count FROM public.webhook_deliveries WHERE id = $1`,
            [deadLetterDeliveryId],
          ),
        );
        return res.rows[0]?.status === 'DELIVERED';
      });

      const finalState = await db.withTenantTx(IDS.orgs.alpha, (c) =>
        c.query<{ status: string; attempts: number; replay_count: number; http_status: number }>(
          `SELECT status, attempts, replay_count, http_status FROM public.webhook_deliveries WHERE id = $1`,
          [deadLetterDeliveryId],
        ),
      );
      expect(finalState.rows[0]).toEqual({
        status: 'DELIVERED',
        attempts: 4,
        replay_count: 1,
        http_status: 200,
      });

      // 3. Redirect (302) is blocked immediately (DEAD_LETTER, never followed)
      nextRedirectLocation = 'http://169.254.169.254/latest/meta-data/';
      const redirEventId = crypto.randomUUID();
      await db.withTenantTx(IDS.orgs.alpha, async (c) => {
        await c.query(
          `INSERT INTO public.outbox_events (
             id, organization_id, event_type, aggregate_type, aggregate_id,
             payload, correlation_id, idempotency_key, status, attempts
           )
           VALUES ($1, $2, 'task.created', 'task', $3, $4::jsonb, 'corr-redir', $5, 'PENDING', 0)`,
          [
            redirEventId,
            IDS.orgs.alpha,
            crypto.randomUUID(),
            JSON.stringify({ organizationId: IDS.orgs.alpha, title: 'Redirect Test' }),
            `t4d.redir:${redirEventId}`,
          ],
        );
      });

      await relay.runOnce();

      await waitForCondition(async () => {
        const res = await db.withTenantTx(IDS.orgs.alpha, (c) =>
          c.query<{ status: string; last_error: string | null }>(
            `SELECT status, last_error FROM public.webhook_deliveries
             WHERE organization_id = $1 AND webhook_endpoint_id = $2 AND event_id = $3`,
            [IDS.orgs.alpha, endpointId, redirEventId],
          ),
        );
        return res.rows[0]?.status === 'DEAD_LETTER';
      });
    } finally {
      await worker.close();
      // Soft-delete test endpoint so it never intercepts subsequent tests
      await db.withTenantTx(IDS.orgs.alpha, (c) =>
        c.query(
          `UPDATE public.webhook_endpoints SET is_active = false, deleted_at = now(), updated_at = now() WHERE id = $1`,
          [endpointId],
        ),
      );
    }
  }, 25_000);

  it('discovers overdue tasks via private.tasks_list_overdue_org_ids and emits task.overdue without duplicates', async () => {
    const overdueTaskId = crypto.randomUUID();
    const doneOverdueTaskId = crypto.randomUUID();
    const fixedDate = new Date('2026-12-06T12:00:00.000Z');

    await db.withTenantTx(IDS.orgs.alpha, async (c) => {
      await c.query(
        `INSERT INTO public.tasks (id, organization_id, project_id, title, status, priority, due_date, updated_at)
         VALUES
           ($1, $2, $3, 'Overdue Active Task 4D', 'IN_PROGRESS', 'HIGH', now() - interval '2 days', now()),
           ($4, $2, $3, 'Overdue Done Task 4D', 'DONE', 'LOW', now() - interval '2 days', now())`,
        [overdueTaskId, IDS.orgs.alpha, IDS.projects.alphaLaunch, doneOverdueTaskId],
      );
    });

    const scanner = new OverdueTaskScanner(
      db,
      {
        intervalMs: 60_000,
        orgLimit: 50,
        now: () => fixedDate,
      },
      logger,
    );

    try {
      const firstRun = await scanner.runOnce();
      expect(firstRun.orgsDiscovered).toBeGreaterThanOrEqual(1);
      expect(firstRun.eventsEmitted).toBeGreaterThanOrEqual(1);

      const emittedForOverdue = await db.withTenantTx(IDS.orgs.alpha, (c) =>
        c.query<{ id: string }>(
          `SELECT id FROM public.outbox_events
           WHERE organization_id = $1 AND idempotency_key = $2`,
          [IDS.orgs.alpha, `task.overdue:${IDS.orgs.alpha}:${overdueTaskId}:2026-12-06`],
        ),
      );
      expect(emittedForOverdue.rowCount).toBe(1);

      const emittedForDone = await db.withTenantTx(IDS.orgs.alpha, (c) =>
        c.query<{ id: string }>(
          `SELECT id FROM public.outbox_events
           WHERE organization_id = $1 AND idempotency_key = $2`,
          [IDS.orgs.alpha, `task.overdue:${IDS.orgs.alpha}:${doneOverdueTaskId}:2026-12-06`],
        ),
      );
      expect(emittedForDone.rowCount).toBe(0);

      // Second run on the same UTC day must emit 0 duplicates for the same task
      const secondRun = await scanner.runOnce();
      expect(secondRun.eventsEmitted).toBe(0);
      expect(secondRun.duplicatesSkipped).toBeGreaterThanOrEqual(1);
    } finally {
      await db.withTenantTx(IDS.orgs.alpha, async (c) => {
        await c.query(`DELETE FROM public.tasks WHERE id IN ($1, $2)`, [
          overdueTaskId,
          doneOverdueTaskId,
        ]);
      });
    }
  });
});
