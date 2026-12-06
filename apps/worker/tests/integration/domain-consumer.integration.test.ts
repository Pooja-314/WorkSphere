import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { QueueEvents, UnrecoverableError } from 'bullmq';
import { parseWorkerEnv } from '../../src/config/env.js';
import { createWorkerLogger } from '../../src/lib/logger.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import {
  buildRedisConnectionOptions,
  createWorkerQueues,
  deriveDeterministicJobId,
  QUEUE_NAMES,
  type OutboxJobPayload,
  type WorkerQueues,
} from '../../src/queues/bullmq.js';
import {
  createDomainEventWorker,
  DomainEventProcessor,
} from '../../src/consumers/domainEvent.consumer.js';
import { WorkerNotificationRepository } from '../../src/consumers/notification.repository.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
  },
  tasks: {
    alphaTask1: '60000000-0000-4000-8000-000000000001',
  },
} as const;

describe('Phase 4B — Live PostgreSQL & Redis Idempotent Domain Event Consumer Suite', () => {
  const queuePrefix = `ws_t4b_${crypto.randomBytes(4).toString('hex')}`;
  const env = parseWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BULLMQ_QUEUE_PREFIX: queuePrefix,
  });
  const logger = createWorkerLogger('silent', 'test');

  let db: WorkerDbClient;
  let queues: WorkerQueues;
  let queueEvents: QueueEvents;
  const createdDeliveryKeys: Array<{ orgId: string; key: string }> = [];

  function buildAssignedEnvelope(overrides?: Partial<OutboxJobPayload>): OutboxJobPayload {
    const idempotencyKey = `test4b.task.assigned:${crypto.randomUUID()}`;
    return {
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
      correlationId: `req-${crypto.randomUUID()}`,
      idempotencyKey,
      createdAt: new Date().toISOString(),
      ...overrides,
    };
  }

  async function countDeliveriesAndNotifications(organizationId: string, deliveryKey: string) {
    return db.withTenantTx(organizationId, async (client) => {
      const res = await client.query<{ delivery_count: string; notification_id: string | null }>(
        `SELECT COUNT(*)::text AS delivery_count, MAX(notification_id::text) AS notification_id
         FROM public.notification_deliveries
         WHERE organization_id = $1 AND idempotency_key = $2`,
        [organizationId, deliveryKey],
      );
      const deliveryCount = Number.parseInt(res.rows[0]?.delivery_count ?? '0', 10);
      const notificationId = res.rows[0]?.notification_id ?? null;
      return { deliveryCount, notificationId };
    });
  }

  beforeAll(async () => {
    const dbUrl = new URL(env.DATABASE_URL);
    if (
      (dbUrl.hostname !== '127.0.0.1' && dbUrl.hostname !== 'localhost') ||
      (dbUrl.port || '5432') !== '5432' ||
      dbUrl.pathname !== '/worksphere'
    ) {
      throw new Error('REFUSED: Phase 4B worker tests only target local 127.0.0.1:5432/worksphere');
    }
    db = new WorkerDbClient(env.DATABASE_URL);
    queues = createWorkerQueues(env.REDIS_URL, queuePrefix);
    queueEvents = new QueueEvents(QUEUE_NAMES.DOMAIN_EVENTS, {
      connection: buildRedisConnectionOptions(env.REDIS_URL),
      prefix: queuePrefix,
    });
    await db.ping();
    expect(await queues.ping()).toBe('PONG');
    await queueEvents.waitUntilReady();
  });

  afterAll(async () => {
    for (const item of createdDeliveryKeys) {
      await db
        .withTenantTx(item.orgId, async (client) => {
          const res = await client.query<{ notification_id: string }>(
            `SELECT notification_id FROM public.notification_deliveries
             WHERE organization_id = $1 AND idempotency_key = $2`,
            [item.orgId, item.key],
          );
          for (const row of res.rows) {
            await client.query(`DELETE FROM public.notifications WHERE id = $1`, [
              row.notification_id,
            ]);
          }
        })
        .catch(() => undefined);
    }
    await queueEvents.close().catch(() => undefined);
    await queues.domainEvents.obliterate({ force: true }).catch(() => undefined);
    await queues.deadLetter.obliterate({ force: true }).catch(() => undefined);
    await queues.close();
    await db.close();
  });

  it('creates notifications idempotently under concurrent duplicate deliveries with zero orphaned rows', async () => {
    const processor = new DomainEventProcessor(db, logger);
    const envelope = buildAssignedEnvelope();
    const deliveryKey = `in_app:${envelope.idempotencyKey}:${IDS.users.alphaMember}`;
    createdDeliveryKeys.push({ orgId: IDS.orgs.alpha, key: deliveryKey });

    // Count existing notifications for alphaMember before the race
    const beforeCount = await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM public.notifications
         WHERE organization_id = $1 AND user_id = $2`,
        [IDS.orgs.alpha, IDS.users.alphaMember],
      );
      return Number.parseInt(res.rows[0]?.count ?? '0', 10);
    });

    // Fire 5 simultaneous duplicate deliveries against live PostgreSQL
    const results = await Promise.all([
      processor.processEvent(envelope),
      processor.processEvent(envelope),
      processor.processEvent(envelope),
      processor.processEvent(envelope),
      processor.processEvent(envelope),
    ]);

    const createdTotal = results.reduce((sum, r) => sum + r.createdCount, 0);
    const dupTotal = results.reduce((sum, r) => sum + r.duplicateCount, 0);
    expect(createdTotal).toBe(1);
    expect(dupTotal).toBe(4);

    // Verify PostgreSQL has EXACTLY +1 notification row (SAVEPOINT rolled back all 4 losers!)
    const afterCount = await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM public.notifications
         WHERE organization_id = $1 AND user_id = $2`,
        [IDS.orgs.alpha, IDS.users.alphaMember],
      );
      return Number.parseInt(res.rows[0]?.count ?? '0', 10);
    });
    expect(afterCount).toBe(beforeCount + 1);

    const { deliveryCount } = await countDeliveriesAndNotifications(IDS.orgs.alpha, deliveryKey);
    expect(deliveryCount).toBe(1);
  });

  it('preserves PostgreSQL idempotency across live BullMQ job eviction and worker replay', async () => {
    const processor = new DomainEventProcessor(db, logger);
    const worker = createDomainEventWorker({
      redisUrl: env.REDIS_URL,
      queuePrefix,
      processor,
      dlqPublisher: queues,
      logger,
    });
    await worker.waitUntilReady();

    try {
      const envelope = buildAssignedEnvelope();
      const deliveryKey = `in_app:${envelope.idempotencyKey}:${IDS.users.alphaMember}`;
      createdDeliveryKeys.push({ orgId: IDS.orgs.alpha, key: deliveryKey });

      // 1. Enqueue & process via live BullMQ worker
      const jobId = await queues.publishDomainEvent(envelope);
      const job1 = await queues.domainEvents.getJob(jobId);
      const res1 = await job1!.waitUntilFinished(queueEvents, 10_000);
      expect(res1.status).toBe('PROCESSED');
      expect(res1.createdCount).toBe(1);

      // 2. Evict completed job from Redis (simulating TTL/count eviction)
      await job1!.remove();
      expect(await queues.domainEvents.getJob(jobId)).toBeUndefined();

      // 3. Re-enqueue identical event -> BullMQ accepts it because job was evicted,
      //    but PostgreSQL idempotency prevents a duplicate notification!
      const jobId2 = await queues.publishDomainEvent(envelope);
      const job2 = await queues.domainEvents.getJob(jobId2);
      const res2 = await job2!.waitUntilFinished(queueEvents, 10_000);
      expect(res2.status).toBe('DUPLICATE');
      expect(res2.createdCount).toBe(0);
      expect(res2.duplicateCount).toBe(1);

      const { deliveryCount } = await countDeliveriesAndNotifications(IDS.orgs.alpha, deliveryKey);
      expect(deliveryCount).toBe(1);
    } finally {
      await worker.close();
    }
  });

  it('rejects cross-org recipient spoofing, handles malformed poison messages without infinite retries, ignores unsupported events, and recovers transient failures', async () => {
    const processor = new DomainEventProcessor(db, logger);

    // 1. Cross-org recipient spoofing (Org Alpha event targeting Org Beta user) -> skipped safely
    const spoofed = buildAssignedEnvelope({
      payload: {
        taskId: IDS.tasks.alphaTask1,
        projectId: IDS.projects.alphaLaunch,
        organizationId: IDS.orgs.alpha,
        actorId: IDS.users.alphaPm,
        previousVersion: 1,
        version: 2,
        oldValues: { assigneeId: null },
        newValues: { assigneeId: IDS.users.betaOwner },
      },
    });
    const spoofRes = await processor.processEvent(spoofed);
    expect(spoofRes.status).toBe('SKIPPED_INVALID_RECIPIENT');
    expect(spoofRes.createdCount).toBe(0);

    // 2. Unsupported event type -> ignored cleanly without throwing
    const unsupported = buildAssignedEnvelope({ eventType: 'billing.invoice_paid' });
    const unsupRes = await processor.processEvent(unsupported);
    expect(unsupRes.status).toBe('IGNORED_UNSUPPORTED');

    // 3. Malformed payload -> UnrecoverableError immediately (no infinite retry) + DLQ routing
    const malformed = buildAssignedEnvelope({
      payload: { badField: true } as unknown as Record<string, unknown>,
    });
    await expect(processor.processEvent(malformed)).rejects.toThrow(UnrecoverableError);

    const dlqWorker = createDomainEventWorker({
      redisUrl: env.REDIS_URL,
      queuePrefix,
      processor,
      dlqPublisher: queues,
      logger,
    });
    await dlqWorker.waitUntilReady();
    try {
      const poisonJobId = await queues.publishDomainEvent(malformed);
      const poisonJob = await queues.domainEvents.getJob(poisonJobId);
      await expect(poisonJob!.waitUntilFinished(queueEvents, 10_000)).rejects.toThrow();

      // Give the failed event listener a brief moment to enqueue DLQ
      await new Promise((r) => setTimeout(r, 200));
      const dlqJobId = deriveDeterministicJobId(malformed.idempotencyKey, 'dlq');
      const dlqJob = await queues.deadLetter.getJob(dlqJobId);
      expect(dlqJob).toBeTruthy();
      expect(dlqJob?.data.attempts).toBe(1);
    } finally {
      await dlqWorker.close();
    }

    // 4. Transient DB error on attempt 1 -> BullMQ retries and succeeds on attempt 2
    let failOnce = true;
    const flakyRepo = new WorkerNotificationRepository();
    const realCreate = flakyRepo.createNotificationIdempotently.bind(flakyRepo);
    flakyRepo.createNotificationIdempotently = async (client, input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Transient PostgreSQL timeout');
      }
      return realCreate(client, input);
    };

    const retryProcessor = new DomainEventProcessor(db, logger, flakyRepo);
    const retryWorker = createDomainEventWorker({
      redisUrl: env.REDIS_URL,
      queuePrefix,
      processor: retryProcessor,
      dlqPublisher: queues,
      logger,
    });
    await retryWorker.waitUntilReady();

    try {
      const retryEnv = buildAssignedEnvelope();
      const deliveryKey = `in_app:${retryEnv.idempotencyKey}:${IDS.users.alphaMember}`;
      createdDeliveryKeys.push({ orgId: IDS.orgs.alpha, key: deliveryKey });

      const retryJob = await queues.domainEvents.add(retryEnv.eventType, retryEnv, {
        jobId: deriveDeterministicJobId(retryEnv.idempotencyKey, 'outbox'),
        attempts: 3,
        backoff: { type: 'fixed', delay: 50 },
      });
      const retryResult = await retryJob.waitUntilFinished(queueEvents, 10_000);
      expect(retryResult.status).toBe('PROCESSED');
      expect(retryResult.createdCount).toBe(1);
    } finally {
      await retryWorker.close();
    }
  });
});
