import crypto from 'node:crypto';
import { Queue, type ConnectionOptions, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';

export const QUEUE_NAMES = {
  DOMAIN_EVENTS: 'domain-events',
  NOTIFICATIONS: 'notifications',
  WORKFLOWS: 'workflows',
  WEBHOOKS: 'webhooks',
  ANALYTICS: 'analytics',
  DEAD_LETTER: 'dead-letter',
} as const;

export interface AnalyticsJobPayload {
  organizationId: string;
  triggeredBy: string;
  requestedAt: string;
  idempotencyKey: string;
}

export type WebhookQueueJobPayload =
  | {
      kind: 'event-fanout';
      event: OutboxJobPayload;
    }
  | {
      kind: 'deliver';
      organizationId: string;
      deliveryId: string;
      replayCount?: number;
    };

export interface OutboxJobPayload {
  outboxEventId: string;
  organizationId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  correlationId: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface DeadLetterJobPayload extends OutboxJobPayload {
  attempts: number;
  lastError: string;
  deadLetteredAt: string;
}

/**
 * Derives a deterministic, BullMQ-safe job ID from the outbox idempotency key.
 * BullMQ rejects colons (`:`) in custom job IDs; a SHA-256 hex digest avoids
 * delimiter conflicts while guaranteeing identical IDs across retries and crash
 * recovery.
 */
export function deriveDeterministicJobId(idempotencyKey: string, prefix = 'outbox'): string {
  const digest = crypto.createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
  return `${prefix}_${digest}`;
}

export function buildRedisConnectionOptions(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbIndex =
    parsed.pathname && parsed.pathname.length > 1
      ? Number.parseInt(parsed.pathname.slice(1), 10)
      : 0;

  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isNaN(dbIndex) ? 0 : dbIndex,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

/**
 * Default BullMQ job options for downstream consumer retries.
 *
 * IMPORTANT (At-Least-Once Semantics):
 * Retaining completed jobs (`age: 3600, count: 1000`) extends BullMQ's
 * best-effort `jobId` deduplication window, but if a completed job is evicted
 * from Redis before PostgreSQL commits `PUBLISHED`, a restarted relay will
 * re-enqueue the event. Downstream consumers MUST therefore enforce
 * PostgreSQL-level idempotency (e.g. `notification_deliveries` unique keys).
 */
export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: {
    type: 'exponential',
    delay: 1000,
  },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 86_400, count: 5000 },
};

export interface OutboxQueuePublisher {
  publishDomainEvent(event: OutboxJobPayload): Promise<string>;
  publishWorkflowEvent?(event: OutboxJobPayload): Promise<string>;
  publishAnalyticsRefresh?(payload: AnalyticsJobPayload): Promise<string>;
  publishWebhookDelivery?(params: {
    organizationId: string;
    deliveryId: string;
    replayCount?: number;
    maxAttempts?: number;
    backoffBaseMs?: number;
  }): Promise<string>;
  publishDeadLetter(event: DeadLetterJobPayload): Promise<string>;
}

export interface WorkerQueues extends OutboxQueuePublisher {
  readonly domainEvents: Queue<OutboxJobPayload>;
  readonly notifications: Queue<OutboxJobPayload>;
  readonly workflows: Queue<OutboxJobPayload>;
  readonly webhooks: Queue<WebhookQueueJobPayload>;
  readonly analytics: Queue<AnalyticsJobPayload>;
  readonly deadLetter: Queue<DeadLetterJobPayload>;
  ping(): Promise<string>;
  close(): Promise<void>;
}

export function createWorkerQueues(redisUrl: string, prefix: string): WorkerQueues {
  const connection = buildRedisConnectionOptions(redisUrl);
  const healthClient = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: true,
  });

  const domainEvents = new Queue<OutboxJobPayload>(QUEUE_NAMES.DOMAIN_EVENTS, {
    connection,
    prefix,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  const notifications = new Queue<OutboxJobPayload>(QUEUE_NAMES.NOTIFICATIONS, {
    connection,
    prefix,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  const workflows = new Queue<OutboxJobPayload>(QUEUE_NAMES.WORKFLOWS, {
    connection,
    prefix,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  const webhooks = new Queue<WebhookQueueJobPayload>(QUEUE_NAMES.WEBHOOKS, {
    connection,
    prefix,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  const analytics = new Queue<AnalyticsJobPayload>(QUEUE_NAMES.ANALYTICS, {
    connection,
    prefix,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  const deadLetter = new Queue<DeadLetterJobPayload>(QUEUE_NAMES.DEAD_LETTER, {
    connection,
    prefix,
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: false,
      removeOnFail: false,
    },
  });

  return {
    domainEvents,
    notifications,
    workflows,
    webhooks,
    analytics,
    deadLetter,

    async publishDomainEvent(event: OutboxJobPayload): Promise<string> {
      if (event.eventType === 'webhook.delivery_replayed') {
        const deliveryId =
          typeof event.payload.deliveryId === 'string'
            ? event.payload.deliveryId
            : event.aggregateId;
        const replayCount =
          typeof event.payload.replayCount === 'number' ? event.payload.replayCount : 1;
        const jobId = deriveDeterministicJobId(event.idempotencyKey, 'wh_replay');
        const job = await webhooks.add(
          'webhook.delivery_replayed',
          {
            kind: 'deliver',
            organizationId: event.organizationId,
            deliveryId,
            replayCount,
          },
          { jobId },
        );
        return job.id ?? jobId;
      }

      const jobId = deriveDeterministicJobId(event.idempotencyKey, 'outbox');
      const job = await domainEvents.add(event.eventType, event, { jobId });
      if (
        event.eventType === 'task.created' ||
        event.eventType === 'task.status_changed' ||
        event.eventType === 'task.overdue'
      ) {
        const wfJobId = deriveDeterministicJobId(event.idempotencyKey, 'wf');
        await workflows.add(event.eventType, event, { jobId: wfJobId });
      }
      const whJobId = deriveDeterministicJobId(event.idempotencyKey, 'wh_evt');
      await webhooks.add(
        `fanout:${event.eventType}`,
        { kind: 'event-fanout', event },
        { jobId: whJobId },
      );
      if (event.eventType.startsWith('task.') || event.eventType.startsWith('project.')) {
        const analyticsJobId = deriveDeterministicJobId(event.idempotencyKey, 'analytics');
        await analytics.add(
          'refresh-tenant-analytics',
          {
            organizationId: event.organizationId,
            triggeredBy: event.eventType,
            requestedAt: event.createdAt,
            idempotencyKey: event.idempotencyKey,
          },
          { jobId: analyticsJobId },
        );
      }
      return job.id ?? jobId;
    },

    async publishAnalyticsRefresh(payload: AnalyticsJobPayload): Promise<string> {
      const analyticsJobId = deriveDeterministicJobId(payload.idempotencyKey, 'analytics');
      const job = await analytics.add('refresh-tenant-analytics', payload, {
        jobId: analyticsJobId,
      });
      return job.id ?? analyticsJobId;
    },

    async publishWorkflowEvent(event: OutboxJobPayload): Promise<string> {
      const wfJobId = deriveDeterministicJobId(event.idempotencyKey, 'wf');
      const job = await workflows.add(event.eventType, event, { jobId: wfJobId });
      return job.id ?? wfJobId;
    },

    async publishWebhookDelivery(params: {
      organizationId: string;
      deliveryId: string;
      replayCount?: number;
      maxAttempts?: number;
      backoffBaseMs?: number;
    }): Promise<string> {
      const replaySuffix = params.replayCount ?? 0;
      const jobId = deriveDeterministicJobId(`${params.deliveryId}:r${replaySuffix}`, 'wh_del');
      const job = await webhooks.add(
        'deliver-webhook',
        {
          kind: 'deliver',
          organizationId: params.organizationId,
          deliveryId: params.deliveryId,
          replayCount: params.replayCount,
        },
        {
          jobId,
          attempts: params.maxAttempts ?? DEFAULT_JOB_OPTIONS.attempts,
          backoff: {
            type: 'exponential',
            delay: params.backoffBaseMs ?? 2000,
          },
        },
      );
      return job.id ?? jobId;
    },

    async publishDeadLetter(event: DeadLetterJobPayload): Promise<string> {
      const jobId = deriveDeterministicJobId(event.idempotencyKey, 'dlq');
      const job = await deadLetter.add(`dlq:${event.eventType}`, event, { jobId });
      return job.id ?? jobId;
    },

    async ping(): Promise<string> {
      if (healthClient.status === 'wait') {
        await healthClient.connect();
      }
      return healthClient.ping();
    },

    async close(): Promise<void> {
      await Promise.allSettled([
        domainEvents.close(),
        notifications.close(),
        workflows.close(),
        webhooks.close(),
        analytics.close(),
        deadLetter.close(),
        healthClient.quit(),
      ]);
    },
  };
}
