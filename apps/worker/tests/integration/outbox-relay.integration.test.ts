import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { parseWorkerEnv } from '../../src/config/env.js';
import { createWorkerLogger } from '../../src/lib/logger.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import {
  createWorkerQueues,
  deriveDeterministicJobId,
  type DeadLetterJobPayload,
  type OutboxJobPayload,
  type OutboxQueuePublisher,
  type WorkerQueues,
} from '../../src/queues/bullmq.js';
import { OutboxRelay, SimulatedCrashError } from '../../src/outbox/outbox.relay.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const ORGS = {
  alpha: '20000000-0000-4000-8000-000000000001',
  beta: '20000000-0000-4000-8000-000000000002',
} as const;

describe('Phase 4A — Live PostgreSQL & Redis Outbox Relay Integration Suite', () => {
  const queuePrefix = `ws_t4a_${crypto.randomBytes(4).toString('hex')}`;
  const env = parseWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BULLMQ_QUEUE_PREFIX: queuePrefix,
  });
  const logger = createWorkerLogger('silent', 'test');

  let db: WorkerDbClient;
  let queues: WorkerQueues;

  async function insertOutboxEvent(
    organizationId: string,
    eventType: string,
    suffix: string,
  ): Promise<{ id: string; idempotencyKey: string }> {
    const idempotencyKey = `test4a.${eventType}:${suffix}:${crypto.randomUUID()}`;
    const aggregateId = crypto.randomUUID();
    const correlationId = `req-${suffix}`;

    return db.withTenantTx(organizationId, async (client) => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO public.outbox_events (
           organization_id, event_type, aggregate_type, aggregate_id,
           payload, correlation_id, idempotency_key, status, attempts
         )
         VALUES ($1, $2, 'task', $3, $4::jsonb, $5, $6, 'PENDING', 0)
         RETURNING id`,
        [
          organizationId,
          eventType,
          aggregateId,
          JSON.stringify({ organizationId, aggregateId, suffix }),
          correlationId,
          idempotencyKey,
        ],
      );
      return { id: res.rows[0]!.id, idempotencyKey };
    });
  }

  async function getOutboxRow(organizationId: string, eventId: string) {
    return db.withTenantTx(organizationId, async (client) => {
      const res = await client.query<{
        id: string;
        status: string;
        attempts: number;
        last_error: string | null;
        published_at: Date | null;
      }>(
        `SELECT id, status, attempts, last_error, published_at
         FROM public.outbox_events
         WHERE organization_id = $1 AND id = $2`,
        [organizationId, eventId],
      );
      return res.rows[0] ?? null;
    });
  }

  beforeAll(async () => {
    const dbUrl = new URL(env.DATABASE_URL);
    if (
      (dbUrl.hostname !== '127.0.0.1' && dbUrl.hostname !== 'localhost') ||
      (dbUrl.port || '5432') !== '5432' ||
      dbUrl.pathname !== '/worksphere'
    ) {
      throw new Error('REFUSED: Phase 4A tests only target local 127.0.0.1:5432/worksphere');
    }
    const redisUrl = new URL(env.REDIS_URL);
    if (redisUrl.hostname !== '127.0.0.1' && redisUrl.hostname !== 'localhost') {
      throw new Error('REFUSED: Phase 4A tests only target local Redis');
    }

    db = new WorkerDbClient(env.DATABASE_URL);
    queues = createWorkerQueues(env.REDIS_URL, queuePrefix);

    await db.ping();
    expect(await queues.ping()).toBe('PONG');

    // Drain any pre-existing pending outbox events from earlier API test runs so
    // Phase 4A assertions start from a clean pending slate in both organizations.
    const bootstrapRelay = new OutboxRelay(
      db,
      queues,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 200, maxAttempts: 5 },
      logger,
    );
    for (let i = 0; i < 5; i++) {
      const s = await bootstrapRelay.runOnce();
      if (s.claimed === 0) break;
    }
    await queues.domainEvents.obliterate({ force: true });
    await queues.deadLetter.obliterate({ force: true });
  });

  afterAll(async () => {
    await queues.domainEvents.obliterate({ force: true }).catch(() => undefined);
    await queues.deadLetter.obliterate({ force: true }).catch(() => undefined);
    await queues.close();
    await db.close();
  });

  it('discovers pending events across multiple organizations, publishes with deterministic job IDs, and enforces tenant isolation', async () => {
    const alphaEv = await insertOutboxEvent(ORGS.alpha, 'task.created', 'multi-alpha');
    const betaEv = await insertOutboxEvent(ORGS.beta, 'task.assigned', 'multi-beta');

    // Tenant isolation: Beta transaction cannot see Alpha's outbox row
    const crossTenantRow = await getOutboxRow(ORGS.beta, alphaEv.id);
    expect(crossTenantRow).toBeNull();

    // Discovery returns both Alpha and Beta org UUIDs
    const discoveredOrgs = await db.listPendingOutboxOrgIds(50, 5);
    expect(discoveredOrgs).toEqual(expect.arrayContaining([ORGS.alpha, ORGS.beta]));

    const relay = new OutboxRelay(
      db,
      queues,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 25, maxAttempts: 5 },
      logger,
    );
    const stats = await relay.runOnce();
    expect(stats.published).toBeGreaterThanOrEqual(2);

    // Verify PostgreSQL state transitions PENDING -> PUBLISHED
    const alphaRow = await getOutboxRow(ORGS.alpha, alphaEv.id);
    const betaRow = await getOutboxRow(ORGS.beta, betaEv.id);
    expect(alphaRow?.status).toBe('PUBLISHED');
    expect(alphaRow?.attempts).toBe(1);
    expect(alphaRow?.published_at).toBeTruthy();
    expect(betaRow?.status).toBe('PUBLISHED');
    expect(betaRow?.attempts).toBe(1);

    // Verify deterministic SHA-256 jobs exist in live Redis
    const alphaJobId = deriveDeterministicJobId(alphaEv.idempotencyKey, 'outbox');
    const betaJobId = deriveDeterministicJobId(betaEv.idempotencyKey, 'outbox');
    const alphaJob = await queues.domainEvents.getJob(alphaJobId);
    const betaJob = await queues.domainEvents.getJob(betaJobId);
    expect(alphaJob?.data.organizationId).toBe(ORGS.alpha);
    expect(betaJob?.data.organizationId).toBe(ORGS.beta);

    // Published-event immutability: PUBLISHED -> PENDING must fail with 23514 trigger error
    await expect(
      db.withTenantTx(ORGS.alpha, async (client) => {
        await client.query(
          `UPDATE public.outbox_events SET status = 'PENDING' WHERE organization_id = $1 AND id = $2`,
          [ORGS.alpha, alphaEv.id],
        );
      }),
    ).rejects.toThrow(/Invalid outbox_events transition/);
  });

  it('serializes concurrent relay instances with FOR UPDATE SKIP LOCKED and prevents duplicate BullMQ jobs', async () => {
    const created: Array<{ id: string; idempotencyKey: string }> = [];
    for (let i = 0; i < 8; i++) {
      created.push(await insertOutboxEvent(ORGS.alpha, 'task.updated', `concurrent-${i}`));
    }

    const r1 = new OutboxRelay(
      db,
      queues,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 3, maxAttempts: 5 },
      logger,
    );
    const r2 = new OutboxRelay(
      db,
      queues,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 3, maxAttempts: 5 },
      logger,
    );
    const r3 = new OutboxRelay(
      db,
      queues,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 3, maxAttempts: 5 },
      logger,
    );

    const [s1, s2, s3] = await Promise.all([r1.runOnce(), r2.runOnce(), r3.runOnce()]);
    const totalPublished = s1.published + s2.published + s3.published;
    expect(totalPublished).toBe(8);

    // Every single row was claimed and published exactly once (attempts === 1)
    for (const ev of created) {
      const row = await getOutboxRow(ORGS.alpha, ev.id);
      expect(row?.status).toBe('PUBLISHED');
      expect(row?.attempts).toBe(1);

      // Re-enqueueing with the same idempotencyKey deduplicates in BullMQ
      const jobId = deriveDeterministicJobId(ev.idempotencyKey, 'outbox');
      const existingJob = await queues.domainEvents.getJob(jobId);
      expect(existingJob).toBeTruthy();
      await queues.publishDomainEvent(existingJob!.data);
      const afterDup = await queues.domainEvents.getJob(jobId);
      expect(afterDup?.id).toBe(jobId);
    }
  });

  it('paces retries with exponential backoff during prolonged Redis outage, recovers cleanly, and routes max-attempt failures to DLQ', async () => {
    // Part A: Prolonged 12-second Redis outage with backoffBaseMs=2000, maxAttempts=5
    // Must NOT burn all 5 attempts in 5 seconds; recovers FAILED -> PUBLISHED once Redis returns.
    const transientEv = await insertOutboxEvent(ORGS.alpha, 'comment.created', 'redis-outage');

    let fakeNow = 1_700_000_000_000;
    let failPublish = true;
    const flakyPublisher: OutboxQueuePublisher = {
      async publishDomainEvent(event: OutboxJobPayload): Promise<string> {
        if (failPublish) {
          throw new Error('ECONNREFUSED redis://127.0.0.1:6379');
        }
        return queues.publishDomainEvent(event);
      },
      async publishDeadLetter(event: DeadLetterJobPayload): Promise<string> {
        return queues.publishDeadLetter(event);
      },
    };

    const recoveryRelay = new OutboxRelay(
      db,
      flakyPublisher,
      {
        pollIntervalMs: 1000,
        backoffBaseMs: 2000,
        backoffMaxMs: 16_000,
        orgDiscoveryLimit: 50,
        batchSize: 25,
        maxAttempts: 5,
        now: () => fakeNow,
      },
      logger,
    );

    // t=0s: Attempt 1 fails -> backoff 2s (nextRetryAt = t+2s)
    const s0 = await recoveryRelay.runOnce();
    expect(s0.failed).toBe(1);
    expect(s0.backedOff).toBe(true);

    // t=1s: Inside backoff window -> skipped without burning attempts
    fakeNow += 1000;
    const s1 = await recoveryRelay.runOnce();
    expect(s1.backedOff).toBe(true);
    expect(s1.claimed).toBe(0);

    // t=2s: Attempt 2 fails -> backoff 4s (nextRetryAt = t+6s)
    fakeNow += 1000;
    const s2 = await recoveryRelay.runOnce();
    expect(s2.failed).toBe(1);
    expect(s2.backedOff).toBe(true);

    // t=3s, 4s, 5s: All skipped during 4s backoff window
    for (let sec = 0; sec < 3; sec++) {
      fakeNow += 1000;
      const skipped = await recoveryRelay.runOnce();
      expect(skipped.backedOff).toBe(true);
      expect(skipped.claimed).toBe(0);
    }

    // t=6s: Attempt 3 fails -> backoff 8s (nextRetryAt = t+14s)
    fakeNow += 1000;
    const s6 = await recoveryRelay.runOnce();
    expect(s6.failed).toBe(1);

    // After 6+ seconds of outage, only 3 of 5 attempts consumed (NOT exhausted!)
    const midOutageRow = await getOutboxRow(ORGS.alpha, transientEv.id);
    expect(midOutageRow?.status).toBe('FAILED');
    expect(midOutageRow?.attempts).toBe(3);
    // Redis URL must be redacted from persisted last_error
    expect(midOutageRow?.last_error).toContain('[REDACTED_REDIS_URL]');
    expect(midOutageRow?.last_error).not.toContain('127.0.0.1:6379');

    // t=14s: Redis recovers -> FAILED -> PUBLISHED on attempt 4, backoff resets to 0
    fakeNow += 8000;
    failPublish = false;
    const recoveredStats = await recoveryRelay.runOnce();
    expect(recoveredStats.published).toBe(1);
    expect(recoveredStats.backedOff).toBe(false);
    expect(recoveryRelay.getBackoffState().consecutiveInfraFailures).toBe(0);

    const recoveredRow = await getOutboxRow(ORGS.alpha, transientEv.id);
    expect(recoveredRow?.status).toBe('PUBLISHED');
    expect(recoveredRow?.attempts).toBe(4);
    expect(recoveredRow?.last_error).toBeNull();

    // Part B: Permanent failure exhausting maxAttempts=2 -> stays FAILED and routes to live Redis DLQ
    const poisonEv = await insertOutboxEvent(ORGS.beta, 'attachment.uploaded', 'max-attempts');
    const alwaysFailPublish: OutboxQueuePublisher = {
      async publishDomainEvent(): Promise<string> {
        throw new Error('Simulated persistent queue rejection');
      },
      async publishDeadLetter(event: DeadLetterJobPayload): Promise<string> {
        return queues.publishDeadLetter(event);
      },
    };

    const dlqRelay = new OutboxRelay(
      db,
      alwaysFailPublish,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 25, maxAttempts: 2 },
      logger,
    );

    const attempt1 = await dlqRelay.runOnce();
    expect(attempt1.failed).toBe(1);
    expect(attempt1.deadLettered).toBe(0);

    const attempt2 = await dlqRelay.runOnce();
    expect(attempt2.failed).toBe(1);
    expect(attempt2.deadLettered).toBe(1);

    const exhaustedRow = await getOutboxRow(ORGS.beta, poisonEv.id);
    expect(exhaustedRow?.status).toBe('FAILED');
    expect(exhaustedRow?.attempts).toBe(2);

    // Verify exhausted event is NO LONGER claimed on a 3rd run
    const attempt3 = await dlqRelay.runOnce();
    expect(attempt3.claimed).toBe(0);

    // Verify DLQ job exists in live Redis dead-letter queue
    const dlqJobId = deriveDeterministicJobId(poisonEv.idempotencyKey, 'dlq');
    const dlqJob = await queues.deadLetter.getJob(dlqJobId);
    expect(dlqJob).toBeTruthy();
    expect(dlqJob?.data.organizationId).toBe(ORGS.beta);
    expect(dlqJob?.data.attempts).toBe(2);
  });

  it('recovers cleanly from a simulated crash between Redis enqueue and PostgreSQL PUBLISHED commit without duplicate jobs', async () => {
    const crashEv = await insertOutboxEvent(ORGS.alpha, 'task.status_changed', 'crash-window');
    const jobId = deriveDeterministicJobId(crashEv.idempotencyKey, 'outbox');

    // Relay 1 crashes AFTER enqueueing to live Redis and BEFORE PostgreSQL COMMIT
    const crashingRelay = new OutboxRelay(
      db,
      queues,
      {
        pollIntervalMs: 1000,
        orgDiscoveryLimit: 50,
        batchSize: 25,
        maxAttempts: 5,
        onAfterEnqueue: (event) => {
          if (event.idempotencyKey === crashEv.idempotencyKey) {
            throw new SimulatedCrashError();
          }
        },
      },
      logger,
    );

    await expect(crashingRelay.runOnce()).rejects.toThrow(SimulatedCrashError);

    // PostgreSQL transaction rolled back -> row is still PENDING (attempts=0)
    const afterCrashRow = await getOutboxRow(ORGS.alpha, crashEv.id);
    expect(afterCrashRow?.status).toBe('PENDING');
    expect(afterCrashRow?.attempts).toBe(0);

    // Meanwhile the job ALREADY exists in live Redis
    const jobAfterCrash = await queues.domainEvents.getJob(jobId);
    expect(jobAfterCrash).toBeTruthy();

    // Relay 2 restarts -> re-claims PENDING row -> BullMQ deduplicates on identical jobId -> commits PUBLISHED
    const restartedRelay = new OutboxRelay(
      db,
      queues,
      { pollIntervalMs: 1000, orgDiscoveryLimit: 50, batchSize: 25, maxAttempts: 5 },
      logger,
    );

    const recoveryStats = await restartedRelay.runOnce();
    expect(recoveryStats.published).toBe(1);

    const finalRow = await getOutboxRow(ORGS.alpha, crashEv.id);
    expect(finalRow?.status).toBe('PUBLISHED');
    expect(finalRow?.attempts).toBe(1);

    // Exactly 1 job exists in Redis for this idempotencyKey
    const allWaiting = await queues.domainEvents.getJobs(['waiting', 'delayed', 'active']);
    const matching = allWaiting.filter((j) => j.data.idempotencyKey === crashEv.idempotencyKey);
    expect(matching).toHaveLength(1);
    expect(matching[0]?.id).toBe(jobId);

    // At-least-once semantics: if a completed job was evicted from Redis BEFORE
    // PostgreSQL committed PUBLISHED, a restarted relay re-enqueues the job cleanly
    // (confirming why downstream DB idempotency is mandatory).
    const evictedEv = await insertOutboxEvent(ORGS.alpha, 'task.updated', 'evicted-before-commit');
    const evictedJobId = deriveDeterministicJobId(evictedEv.idempotencyKey, 'outbox');
    const crashBeforeEvictRelay = new OutboxRelay(
      db,
      queues,
      {
        pollIntervalMs: 1000,
        orgDiscoveryLimit: 50,
        batchSize: 25,
        maxAttempts: 5,
        onAfterEnqueue: async (event) => {
          if (event.idempotencyKey === evictedEv.idempotencyKey) {
            const job = await queues.domainEvents.getJob(evictedJobId);
            await job?.remove();
            throw new SimulatedCrashError();
          }
        },
      },
      logger,
    );

    await expect(crashBeforeEvictRelay.runOnce()).rejects.toThrow(SimulatedCrashError);
    expect(await queues.domainEvents.getJob(evictedJobId)).toBeUndefined();
    expect((await getOutboxRow(ORGS.alpha, evictedEv.id))?.status).toBe('PENDING');

    const replayStats = await restartedRelay.runOnce();
    expect(replayStats.published).toBe(1);
    expect((await getOutboxRow(ORGS.alpha, evictedEv.id))?.status).toBe('PUBLISHED');
    expect(await queues.domainEvents.getJob(evictedJobId)).toBeTruthy();
  });
});
