import crypto from 'node:crypto';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { WorkerEnv } from '../config/env.js';
import type { WorkerDbClient } from '../db/workerDb.js';
import {
  buildRedisConnectionOptions,
  QUEUE_NAMES,
  type OutboxJobPayload,
  type OutboxQueuePublisher,
  type WebhookQueueJobPayload,
} from '../queues/bullmq.js';
import { SsrfBlockedError, type SsrfValidationOptions } from './ssrfGuard.js';
import { sendSignedWebhookRequest } from './webhook.http.js';
import {
  WorkerWebhookRepository,
  type WebhookDeliveryWithEndpointRow,
} from './webhook.repository.js';
import {
  decryptWebhookSecret,
  parseWebhookEncryptionKeyring,
  signWebhookPayload,
  type WebhookEncryptionKeyring,
} from './webhookCrypto.js';

export interface WebhookProcessorOptions {
  keyring: WebhookEncryptionKeyring;
  timeoutMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  ssrfOptions?: SsrfValidationOptions;
}

export interface WebhookDeliveryOutcome {
  status:
    | 'FANOUT_ENQUEUED'
    | 'DELIVERED'
    | 'SKIPPED_ALREADY_DELIVERED'
    | 'SKIPPED_NOT_FOUND'
    | 'DEAD_LETTERED';
  deliveryId?: string;
  enqueuedCount?: number;
  httpStatus?: number;
}

export function resolveWorkerWebhookKeyring(env: WorkerEnv): WebhookEncryptionKeyring {
  if (env.WEBHOOK_ENCRYPTION_KEYS) {
    return parseWebhookEncryptionKeyring(
      env.WEBHOOK_ENCRYPTION_KEYS,
      env.WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION,
      { allowPlaceholders: env.NODE_ENV !== 'production' },
    );
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('WEBHOOK_ENCRYPTION_KEYS is required in production');
  }
  // Dev/test fallback when WEBHOOK_ENCRYPTION_KEYS is not explicitly set in local .env
  // Matches API's local dev/test fallback so API-encrypted secrets decrypt cleanly in local dev.
  const fallbackKey = crypto
    .createHash('sha256')
    .update('worksphere-local-dev-webhook-keyring-v1')
    .digest('hex');
  return parseWebhookEncryptionKeyring(`1:${fallbackKey}`, 1, { allowPlaceholders: true });
}

/** Why this delivery must not be sent, or null when it may be. */
function blockedReason(record: WebhookDeliveryWithEndpointRow): string | null {
  if (!record.endpoint_is_active || record.endpoint_deleted_at !== null) {
    return 'Webhook endpoint is inactive or deleted';
  }
  return record.endpoint_is_authorized
    ? null
    : 'The person who set this webhook address can no longer manage webhooks';
}

export class WebhookProcessor {
  private readonly repo: WorkerWebhookRepository;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly publisher: OutboxQueuePublisher,
    private readonly options: WebhookProcessorOptions,
    private readonly logger?: Logger,
    repo?: WorkerWebhookRepository,
  ) {
    this.repo = repo ?? new WorkerWebhookRepository();
  }

  public async fanOutEvent(event: OutboxJobPayload): Promise<WebhookDeliveryOutcome> {
    const deliveriesToEnqueue = await this.db.withTenantTx(event.organizationId, async (client) => {
      const endpoints = await this.repo.findMatchingActiveEndpoints(
        client,
        event.organizationId,
        event.eventType,
      );

      const deliveryIds: string[] = [];
      for (const ep of endpoints) {
        const deliveryIdempotencyKey = `wh:${ep.id}:${event.outboxEventId}`;
        const ensured = await this.repo.ensureDeliveryRecord(client, {
          organizationId: event.organizationId,
          webhookEndpointId: ep.id,
          eventId: event.outboxEventId,
          eventType: event.eventType,
          idempotencyKey: deliveryIdempotencyKey,
          payload: {
            id: event.outboxEventId,
            type: event.eventType,
            organizationId: event.organizationId,
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            correlationId: event.correlationId,
            createdAt: event.createdAt,
            data: event.payload,
          },
        });
        if (ensured) {
          deliveryIds.push(ensured.deliveryId);
        }
      }
      return deliveryIds;
    });

    for (const deliveryId of deliveriesToEnqueue) {
      await this.publisher.publishWebhookDelivery?.({
        organizationId: event.organizationId,
        deliveryId,
        replayCount: 0,
        maxAttempts: this.options.maxAttempts,
        backoffBaseMs: this.options.backoffBaseMs,
      });
    }

    return {
      status: 'FANOUT_ENQUEUED',
      enqueuedCount: deliveriesToEnqueue.length,
    };
  }

  public async executeDelivery(
    organizationId: string,
    deliveryId: string,
    attemptContext: { attemptsMade: number; maxAttempts: number },
  ): Promise<WebhookDeliveryOutcome> {
    const loadRecord = () =>
      this.db.withTenantTx(organizationId, (client) =>
        this.repo.findDeliveryWithEndpoint(client, organizationId, deliveryId),
      );
    const record = await loadRecord();

    if (!record) {
      return { status: 'SKIPPED_NOT_FOUND', deliveryId };
    }

    if (record.status === 'DELIVERED') {
      return { status: 'SKIPPED_ALREADY_DELIVERED', deliveryId };
    }

    const deadLetter = async (httpStatus: number | null, errorMessage: string): Promise<void> => {
      await this.db.withTenantTx(organizationId, (client) =>
        this.repo.markFailedOrDeadLetter(client, {
          organizationId,
          deliveryId,
          status: 'DEAD_LETTER',
          httpStatus,
          lastError: errorMessage,
        }),
      );
      await this.publisher.publishDeadLetter({
        outboxEventId: record.event_id,
        organizationId,
        eventType: record.event_type,
        aggregateType: 'webhook_delivery',
        aggregateId: deliveryId,
        payload: {
          deliveryId,
          webhookEndpointId: record.webhook_endpoint_id,
          httpStatus,
        },
        correlationId: `webhook-delivery:${deliveryId}`,
        idempotencyKey: `wh-dlq:${deliveryId}:r${record.replay_count}:a${record.attempts + 1}`,
        createdAt: new Date().toISOString(),
        attempts: record.attempts + 1,
        lastError: errorMessage,
        deadLetteredAt: new Date().toISOString(),
      });
    };

    const stopIfBlocked = async (current: WebhookDeliveryWithEndpointRow): Promise<void> => {
      const reason = blockedReason(current);
      if (reason) {
        await deadLetter(null, reason);
        throw new UnrecoverableError(reason);
      }
    };
    await stopIfBlocked(record);

    let signingSecret: string;
    try {
      signingSecret = decryptWebhookSecret(
        record.endpoint_secret_ciphertext,
        record.endpoint_secret_key_version,
        organizationId,
        record.webhook_endpoint_id,
        this.options.keyring,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook secret decryption failed';
      await deadLetter(null, msg);
      throw new UnrecoverableError(msg);
    }

    const rawBody = JSON.stringify(record.payload);
    const timestampSeconds = Math.floor(Date.now() / 1000);
    const signatureHeader = signWebhookPayload(signingSecret, rawBody, timestampSeconds);

    try {
      const response = await sendSignedWebhookRequest({
        url: record.endpoint_url,
        body: rawBody,
        headers: {
          'X-WorkSphere-Event': record.event_type,
          'X-WorkSphere-Delivery': deliveryId,
          'X-WorkSphere-Timestamp': String(timestampSeconds),
          'X-WorkSphere-Signature': signatureHeader,
        },
        timeoutMs: this.options.timeoutMs,
        ssrfOptions: this.options.ssrfOptions,
        beforeSend: async () => {
          const current = await loadRecord();
          if (!current || current.endpoint_url !== record.endpoint_url) {
            throw new Error('Webhook address changed while the delivery was being prepared');
          }
          await stopIfBlocked(current);
        },
      });

      if (response.statusCode >= 200 && response.statusCode < 300) {
        await this.db.withTenantTx(organizationId, (client) =>
          this.repo.markDelivered(client, organizationId, deliveryId, response.statusCode),
        );
        return {
          status: 'DELIVERED',
          deliveryId,
          httpStatus: response.statusCode,
        };
      }

      const errorMessage =
        response.statusCode >= 300 && response.statusCode < 400
          ? `Webhook redirect blocked (HTTP ${response.statusCode})`
          : `Webhook receiver returned HTTP ${response.statusCode}`;

      // 3xx redirects are never followed and are non-retriable SSRF policy violations
      if (response.statusCode >= 300 && response.statusCode < 400) {
        await deadLetter(response.statusCode, errorMessage);
        throw new UnrecoverableError(errorMessage);
      }

      const isFinalAttempt = attemptContext.attemptsMade + 1 >= attemptContext.maxAttempts;
      if (isFinalAttempt) {
        await deadLetter(response.statusCode, errorMessage);
      } else {
        await this.db.withTenantTx(organizationId, (client) =>
          this.repo.markFailedOrDeadLetter(client, {
            organizationId,
            deliveryId,
            status: 'FAILED',
            httpStatus: response.statusCode,
            lastError: errorMessage,
          }),
        );
      }
      throw new Error(errorMessage);
    } catch (err) {
      if (err instanceof UnrecoverableError) {
        throw err;
      }
      if (err instanceof SsrfBlockedError) {
        await deadLetter(null, err.message);
        throw new UnrecoverableError(err.message);
      }

      // If error was thrown by non-2xx block above, DB was already updated; otherwise record network/timeout failure
      const message = err instanceof Error ? err.message : 'Webhook delivery failed';
      if (!message.startsWith('Webhook receiver returned HTTP')) {
        const isFinalAttempt = attemptContext.attemptsMade + 1 >= attemptContext.maxAttempts;
        if (isFinalAttempt) {
          await deadLetter(null, message);
        } else {
          await this.db.withTenantTx(organizationId, (client) =>
            this.repo.markFailedOrDeadLetter(client, {
              organizationId,
              deliveryId,
              status: 'FAILED',
              httpStatus: null,
              lastError: message,
            }),
          );
        }
      }

      this.logger?.warn(
        {
          deliveryId,
          organizationId,
          attemptsMade: attemptContext.attemptsMade + 1,
          maxAttempts: attemptContext.maxAttempts,
          error: message,
        },
        'Webhook delivery attempt failed',
      );
      throw err;
    }
  }

  public async processJob(job: Job<WebhookQueueJobPayload>): Promise<WebhookDeliveryOutcome> {
    if (job.data.kind === 'event-fanout') {
      return this.fanOutEvent(job.data.event);
    }
    const maxAttempts = job.opts.attempts ?? this.options.maxAttempts;
    return this.executeDelivery(job.data.organizationId, job.data.deliveryId, {
      attemptsMade: job.attemptsMade,
      maxAttempts,
    });
  }
}

export function createWebhookWorker(params: {
  redisUrl: string;
  queuePrefix: string;
  processor: WebhookProcessor;
  logger?: Logger;
}): Worker<WebhookQueueJobPayload> {
  const connection = buildRedisConnectionOptions(params.redisUrl);
  const worker = new Worker<WebhookQueueJobPayload>(
    QUEUE_NAMES.WEBHOOKS,
    async (job) => params.processor.processJob(job),
    {
      connection,
      prefix: params.queuePrefix,
      concurrency: 5,
    },
  );

  worker.on('failed', (job, err) => {
    params.logger?.warn(
      { jobId: job?.id, name: job?.name, attemptsMade: job?.attemptsMade, error: err.message },
      'Webhook worker job failed',
    );
  });

  return worker;
}
