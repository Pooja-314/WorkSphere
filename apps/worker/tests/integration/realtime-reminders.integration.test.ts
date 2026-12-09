import crypto from 'node:crypto';
import path from 'node:path';
import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import { parseWorkerEnv } from '../../src/config/env.js';
import { createWorkerLogger } from '../../src/lib/logger.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import {
  DomainEventProcessor,
  realtimeOrgEventsChannel,
  RedisRealtimeEventPublisher,
  type SanitizedRealtimeDomainEvent,
} from '../../src/consumers/domainEvent.consumer.js';
import {
  buildDueSoonIdempotencyKey,
  DueReminderScanner,
} from '../../src/reminders/dueReminder.scanner.js';
import {
  AnalyticsRefreshProcessor,
  analyticsSnapshotRedisKey,
} from '../../src/analytics/analytics.processor.js';
import type { OutboxJobPayload } from '../../src/queues/bullmq.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
  },
  tasks: {
    alphaTask1: '60000000-0000-4000-8000-000000000001',
  },
} as const;

function utcDateKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

describe('P1-Batch-1 — Pre-Due Reminder Scanner & Redis Pub/Sub Domain Event Fan-Out Suite', () => {
  const env = parseWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
  });
  const logger = createWorkerLogger('silent', 'test');

  let db: WorkerDbClient;
  const createdTaskIds: Array<{ orgId: string; taskId: string }> = [];
  const createdOutboxKeys: Array<{ orgId: string; key: string }> = [];
  const createdDeliveryKeys: Array<{ orgId: string; key: string }> = [];

  beforeAll(async () => {
    const dbUrl = new URL(env.DATABASE_URL);
    if (
      (dbUrl.hostname !== '127.0.0.1' && dbUrl.hostname !== 'localhost') ||
      (dbUrl.port || '5432') !== '5432' ||
      dbUrl.pathname !== '/worksphere'
    ) {
      throw new Error(
        'REFUSED: Worker integration tests only target local 127.0.0.1:5432/worksphere',
      );
    }
    db = new WorkerDbClient(env.DATABASE_URL);
    await db.ping();
  });

  afterAll(async () => {
    for (const item of createdDeliveryKeys) {
      await db
        .withTenantTx(item.orgId, async (client) => {
          const res = await client.query<{ notification_id: string }>(
            `DELETE FROM public.notification_deliveries
             WHERE organization_id = $1 AND idempotency_key = $2
             RETURNING notification_id`,
            [item.orgId, item.key],
          );
          for (const row of res.rows) {
            await client.query(
              `DELETE FROM public.notifications WHERE organization_id = $1 AND id = $2`,
              [item.orgId, row.notification_id],
            );
          }
        })
        .catch(() => undefined);
    }

    for (const item of createdOutboxKeys) {
      await db
        .withTenantTx(item.orgId, async (client) => {
          await client.query(
            `DELETE FROM public.outbox_events WHERE organization_id = $1 AND idempotency_key = $2`,
            [item.orgId, item.key],
          );
        })
        .catch(() => undefined);
    }

    for (const item of createdTaskIds) {
      await db
        .withTenantTx(item.orgId, async (client) => {
          await client.query(`DELETE FROM public.tasks WHERE organization_id = $1 AND id = $2`, [
            item.orgId,
            item.taskId,
          ]);
        })
        .catch(() => undefined);
    }

    await db.close();
  });

  it('discovers open tasks due within 24h under RLS and emits idempotent task.due_soon reminders without duplicates', async () => {
    const fixedNow = new Date();
    const todayUtc = utcDateKey(fixedNow);

    const dueSoonTaskId = crypto.randomUUID();
    const farFutureTaskId = crypto.randomUUID();
    const doneDueSoonTaskId = crypto.randomUUID();
    const overdueTaskId = crypto.randomUUID();

    const dueIn6Hours = new Date(Date.now() + 6 * 60 * 60 * 1000);
    const dueIn48Hours = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const due2HoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

    await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const rows = [
        {
          id: dueSoonTaskId,
          title: 'Due within 6h open task',
          status: 'IN_PROGRESS',
          dueDate: dueIn6Hours,
        },
        {
          id: farFutureTaskId,
          title: 'Due in 48h open task',
          status: 'TODO',
          dueDate: dueIn48Hours,
        },
        {
          id: doneDueSoonTaskId,
          title: 'Due within 6h DONE task',
          status: 'DONE',
          dueDate: dueIn6Hours,
        },
        {
          id: overdueTaskId,
          title: 'Already overdue task',
          status: 'TODO',
          dueDate: due2HoursAgo,
        },
      ];

      for (const row of rows) {
        await client.query(
          `INSERT INTO public.tasks (
             id, organization_id, project_id, title, status, priority,
             assignee_id, due_date, version, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5::public."TaskStatus", 'MEDIUM'::public."TaskPriority",
             $6, $7, 1, now()
           )`,
          [
            row.id,
            IDS.orgs.alpha,
            IDS.projects.alphaLaunch,
            row.title,
            row.status,
            IDS.users.alphaMember,
            row.dueDate,
          ],
        );
        createdTaskIds.push({ orgId: IDS.orgs.alpha, taskId: row.id });
      }
    });

    const expectedKey = buildDueSoonIdempotencyKey(IDS.orgs.alpha, dueSoonTaskId, todayUtc);
    createdOutboxKeys.push({ orgId: IDS.orgs.alpha, key: expectedKey });
    createdDeliveryKeys.push({ orgId: IDS.orgs.alpha, key: expectedKey });

    const scanner = new DueReminderScanner(
      db,
      {
        intervalMs: 60_000,
        orgLimit: 10,
        now: () => fixedNow,
      },
      logger,
    );

    // First scan: emits exactly 1 outbox event and 1 in-app notification for dueSoonTaskId
    const firstStats = await scanner.runOnce([IDS.orgs.alpha]);
    expect(firstStats.orgsDiscovered).toBe(1);
    expect(firstStats.eventsEmitted).toBeGreaterThanOrEqual(1);
    expect(firstStats.notificationsCreated).toBeGreaterThanOrEqual(1);

    // Verify exact DB state for our target task and non-target tasks
    const afterFirst = await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const outbox = await client.query<{ aggregate_id: string; idempotency_key: string }>(
        `SELECT aggregate_id, idempotency_key
         FROM public.outbox_events
         WHERE organization_id = $1
           AND event_type = 'task.due_soon'
           AND aggregate_id = ANY($2::uuid[])`,
        [IDS.orgs.alpha, [dueSoonTaskId, farFutureTaskId, doneDueSoonTaskId, overdueTaskId]],
      );
      const deliveries = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.notification_deliveries
         WHERE organization_id = $1 AND idempotency_key = $2`,
        [IDS.orgs.alpha, expectedKey],
      );
      return {
        outboxRows: outbox.rows,
        deliveryCount: Number.parseInt(deliveries.rows[0]?.count ?? '0', 10),
      };
    });

    expect(afterFirst.outboxRows).toHaveLength(1);
    expect(afterFirst.outboxRows[0]?.aggregate_id).toBe(dueSoonTaskId);
    expect(afterFirst.outboxRows[0]?.idempotency_key).toBe(expectedKey);
    expect(afterFirst.deliveryCount).toBe(1);

    // Second scan on the same UTC day: zero duplicate outbox rows and zero duplicate notifications
    const secondStats = await scanner.runOnce([IDS.orgs.alpha]);
    expect(secondStats.eventsEmitted).toBe(0);
    expect(secondStats.notificationsCreated).toBe(0);
    expect(secondStats.duplicatesSkipped).toBeGreaterThanOrEqual(1);

    const afterSecond = await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const outbox = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.outbox_events
         WHERE organization_id = $1 AND idempotency_key = $2`,
        [IDS.orgs.alpha, expectedKey],
      );
      const deliveries = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.notification_deliveries
         WHERE organization_id = $1 AND idempotency_key = $2`,
        [IDS.orgs.alpha, expectedKey],
      );
      return {
        outboxCount: Number.parseInt(outbox.rows[0]?.count ?? '0', 10),
        deliveryCount: Number.parseInt(deliveries.rows[0]?.count ?? '0', 10),
      };
    });

    expect(afterSecond.outboxCount).toBe(1);
    expect(afterSecond.deliveryCount).toBe(1);
  });

  it('publishes sanitized tenant-scoped domain events to Redis Pub/Sub after durable PostgreSQL processing', async () => {
    const subscriber = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
    const publisher = new RedisRealtimeEventPublisher(env.REDIS_URL, logger);

    const alphaChannel = realtimeOrgEventsChannel(IDS.orgs.alpha);
    const betaChannel = realtimeOrgEventsChannel(IDS.orgs.beta);
    const alphaMessages: string[] = [];
    const betaMessages: string[] = [];

    try {
      await subscriber.subscribe(alphaChannel, betaChannel);
      subscriber.on('message', (channel: string, message: string) => {
        if (channel === alphaChannel) {
          alphaMessages.push(message);
        } else if (channel === betaChannel) {
          betaMessages.push(message);
        }
      });

      const processor = new DomainEventProcessor(db, logger, undefined, publisher);
      const idempotencyKey = `test-p1.task.assigned:${crypto.randomUUID()}`;
      const deliveryKey = `in_app:${idempotencyKey}:${IDS.users.alphaMember}`;
      createdDeliveryKeys.push({ orgId: IDS.orgs.alpha, key: deliveryKey });

      const envelope: OutboxJobPayload = {
        outboxEventId: crypto.randomUUID(),
        organizationId: IDS.orgs.alpha,
        eventType: 'task.assigned',
        aggregateType: 'task',
        aggregateId: IDS.tasks.alphaTask1,
        payload: {
          taskId: IDS.tasks.alphaTask1,
          projectId: IDS.projects.alphaLaunch,
          organizationId: IDS.orgs.alpha,
          actorId: IDS.users.alphaPm,
          previousVersion: 1,
          version: 2,
          oldValues: { assigneeId: null },
          newValues: { assigneeId: IDS.users.alphaMember },
        },
        correlationId: `corr-${crypto.randomUUID()}`,
        idempotencyKey,
        createdAt: new Date().toISOString(),
      };

      const firstResult = await processor.processEvent(envelope);
      expect(firstResult.status).toBe('PROCESSED');
      expect(firstResult.createdCount).toBe(1);

      const deadline = Date.now() + 5_000;
      while (alphaMessages.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(alphaMessages).toHaveLength(1);
      expect(betaMessages).toHaveLength(0);

      const parsed = JSON.parse(alphaMessages[0]!) as Record<string, unknown>;
      const expectedKeys: Array<keyof SanitizedRealtimeDomainEvent> = [
        'eventId',
        'organizationId',
        'eventType',
        'entityType',
        'entityId',
        'occurredAt',
      ];
      expect(Object.keys(parsed).sort()).toEqual([...expectedKeys].sort());
      expect(parsed.eventId).toBe(envelope.outboxEventId);
      expect(parsed.organizationId).toBe(IDS.orgs.alpha);
      expect(parsed.eventType).toBe('task.assigned');
      expect(parsed.entityType).toBe('task');
      expect(parsed.entityId).toBe(IDS.tasks.alphaTask1);
      expect(parsed.occurredAt).toBe(envelope.createdAt);

      // Reprocessing the exact same event is a DUPLICATE and does not re-publish to Redis
      const dupResult = await processor.processEvent(envelope);
      expect(dupResult.status).toBe('DUPLICATE');
      await new Promise((r) => setTimeout(r, 200));
      expect(alphaMessages).toHaveLength(1);
      expect(betaMessages).toHaveLength(0);
    } finally {
      await publisher.close();
      await subscriber.quit().catch(() => subscriber.disconnect());
    }
  });

  it('persists registered reminder organizations in Redis and recovers them after a simulated worker restart', async () => {
    const testPrefix = `worksphere_test_rem_${crypto.randomUUID().slice(0, 8)}`;
    const redis = new Redis(env.REDIS_URL);

    // Instance 1 registers Org Alpha and persists it to Redis before shutting down
    const scannerBeforeRestart = new DueReminderScanner(
      db,
      {
        intervalMs: 60_000,
        orgLimit: 10,
        redisUrl: env.REDIS_URL,
        redisKeyPrefix: testPrefix,
      },
      logger,
    );

    // Instance 2 simulates a cold worker restart with empty in-memory registeredOrgIds
    const scannerAfterRestart = new DueReminderScanner(
      db,
      {
        intervalMs: 60_000,
        orgLimit: 10,
        redisUrl: env.REDIS_URL,
        redisKeyPrefix: testPrefix,
      },
      logger,
    );

    try {
      await scannerBeforeRestart.persistOrgToRedis(IDS.orgs.alpha);
      await scannerBeforeRestart.stop();

      const stats = await scannerAfterRestart.runOnce();
      expect(stats.orgsDiscovered).toBeGreaterThanOrEqual(1);
    } finally {
      await scannerAfterRestart.stop();
      await redis.del(`${testPrefix}:reminders:orgs`);
      await redis.quit().catch(() => redis.disconnect());
    }
  });

  it('executes tenant-scoped background analytics refresh under FORCE RLS, caches snapshot in Redis, and emits analytics.refreshed', async () => {
    const testPrefix = `worksphere_test_an_${crypto.randomUUID().slice(0, 8)}`;
    const redis = new Redis(env.REDIS_URL);
    const publishedEvents: SanitizedRealtimeDomainEvent[] = [];

    const processor = new AnalyticsRefreshProcessor(db, logger, {
      redisUrl: env.REDIS_URL,
      redisKeyPrefix: testPrefix,
      snapshotTtlSeconds: 60,
      realtimePublisher: {
        publish: async (evt) => {
          publishedEvents.push(evt);
        },
        close: async () => undefined,
      },
    });

    try {
      const snapshot = await processor.process({
        organizationId: IDS.orgs.alpha,
        triggeredBy: 'task.updated',
        requestedAt: new Date().toISOString(),
        idempotencyKey: `test_an_${crypto.randomUUID()}`,
      });

      expect(snapshot.organizationId).toBe(IDS.orgs.alpha);
      expect(snapshot.totalProjects).toBeGreaterThanOrEqual(1);
      expect(snapshot.totalTasks).toBeGreaterThanOrEqual(1);
      expect(snapshot.completionRatePct).toBeGreaterThanOrEqual(0);
      expect(snapshot.completionRatePct).toBeLessThanOrEqual(100);

      // Verify Redis snapshot cached strictly under Org Alpha's tenant key
      const cachedRaw = await redis.get(analyticsSnapshotRedisKey(IDS.orgs.alpha, testPrefix));
      expect(cachedRaw).toBeTruthy();
      const cached = JSON.parse(cachedRaw!) as { organizationId: string; totalTasks: number };
      expect(cached.organizationId).toBe(IDS.orgs.alpha);
      expect(cached.totalTasks).toBe(snapshot.totalTasks);

      // Org Beta key must NOT be populated
      const betaRaw = await redis.get(analyticsSnapshotRedisKey(IDS.orgs.beta, testPrefix));
      expect(betaRaw).toBeNull();

      // Realtime analytics.refreshed event emitted strictly for Org Alpha
      expect(publishedEvents).toHaveLength(1);
      expect(publishedEvents[0]?.eventType).toBe('analytics.refreshed');
      expect(publishedEvents[0]?.organizationId).toBe(IDS.orgs.alpha);
    } finally {
      await processor.close();
      await redis.del(analyticsSnapshotRedisKey(IDS.orgs.alpha, testPrefix));
      await redis.quit().catch(() => redis.disconnect());
    }
  });
});
