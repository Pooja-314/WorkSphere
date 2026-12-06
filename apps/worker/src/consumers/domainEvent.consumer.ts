import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { WorkerDbClient } from '../db/workerDb.js';
import {
  buildRedisConnectionOptions,
  QUEUE_NAMES,
  type OutboxJobPayload,
  type OutboxQueuePublisher,
} from '../queues/bullmq.js';
import {
  attachmentUploadedPayloadSchema,
  commentCreatedPayloadSchema,
  NON_NOTIFICATION_EVENT_TYPES,
  outboxJobEnvelopeSchema,
  taskAssignedPayloadSchema,
  taskCreatedPayloadSchema,
  taskStatusChangedPayloadSchema,
  type ValidatedOutboxEnvelope,
} from './event.schemas.js';
import { WorkerNotificationRepository } from './notification.repository.js';

export type EventProcessStatus =
  | 'PROCESSED'
  | 'DUPLICATE'
  | 'NO_ACTION'
  | 'SKIPPED_INVALID_RECIPIENT'
  | 'SKIPPED_RESOURCE_MISSING'
  | 'IGNORED_UNSUPPORTED';

export interface DomainEventProcessResult {
  status: EventProcessStatus;
  createdCount: number;
  duplicateCount: number;
}

interface ResolvedNotificationIntent {
  taskId: string;
  actorId: string;
  explicitRecipientId?: string | null;
  type: string;
  buildMessage: (taskTitle: string) => { title: string; body: string };
  metadata: Record<string, unknown>;
}

function parseIntent(envelope: ValidatedOutboxEnvelope): ResolvedNotificationIntent | null {
  switch (envelope.eventType) {
    case 'task.created': {
      const parsed = taskCreatedPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) {
        throw new UnrecoverableError('Malformed task.created event payload');
      }
      if (parsed.data.organizationId !== envelope.organizationId) {
        throw new UnrecoverableError('Organization ID mismatch in task.created payload');
      }
      if (!parsed.data.assigneeId) {
        return null;
      }
      return {
        taskId: parsed.data.taskId,
        actorId: parsed.data.actorId,
        explicitRecipientId: parsed.data.assigneeId,
        type: 'TASK_ASSIGNED',
        buildMessage: (taskTitle) => ({
          title: 'New task assigned to you',
          body: `You were assigned to task "${taskTitle}".`,
        }),
        metadata: {
          taskId: parsed.data.taskId,
          projectId: parsed.data.projectId,
          actorId: parsed.data.actorId,
          eventType: envelope.eventType,
        },
      };
    }

    case 'task.assigned': {
      const parsed = taskAssignedPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) {
        throw new UnrecoverableError('Malformed task.assigned event payload');
      }
      if (parsed.data.organizationId !== envelope.organizationId) {
        throw new UnrecoverableError('Organization ID mismatch in task.assigned payload');
      }
      if (!parsed.data.newValues.assigneeId) {
        return null;
      }
      return {
        taskId: parsed.data.taskId,
        actorId: parsed.data.actorId,
        explicitRecipientId: parsed.data.newValues.assigneeId,
        type: 'TASK_ASSIGNED',
        buildMessage: (taskTitle) => ({
          title: 'Task assigned to you',
          body: `Task "${taskTitle}" was assigned to you.`,
        }),
        metadata: {
          taskId: parsed.data.taskId,
          projectId: parsed.data.projectId,
          actorId: parsed.data.actorId,
          version: parsed.data.version,
          eventType: envelope.eventType,
        },
      };
    }

    case 'task.status_changed': {
      const parsed = taskStatusChangedPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) {
        throw new UnrecoverableError('Malformed task.status_changed event payload');
      }
      if (parsed.data.organizationId !== envelope.organizationId) {
        throw new UnrecoverableError('Organization ID mismatch in task.status_changed payload');
      }
      return {
        taskId: parsed.data.taskId,
        actorId: parsed.data.actorId,
        type: 'TASK_STATUS_CHANGED',
        buildMessage: (taskTitle) => ({
          title: 'Task status updated',
          body: `Task "${taskTitle}" status changed to ${parsed.data.newValues.status}.`,
        }),
        metadata: {
          taskId: parsed.data.taskId,
          projectId: parsed.data.projectId,
          actorId: parsed.data.actorId,
          newStatus: parsed.data.newValues.status,
          version: parsed.data.version,
          eventType: envelope.eventType,
        },
      };
    }

    case 'comment.created': {
      const parsed = commentCreatedPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) {
        throw new UnrecoverableError('Malformed comment.created event payload');
      }
      if (parsed.data.organizationId !== envelope.organizationId) {
        throw new UnrecoverableError('Organization ID mismatch in comment.created payload');
      }
      return {
        taskId: parsed.data.taskId,
        actorId: parsed.data.authorId,
        type: 'COMMENT_ADDED',
        buildMessage: (taskTitle) => ({
          title: 'New comment on your task',
          body: `A new comment was posted on task "${taskTitle}".`,
        }),
        metadata: {
          commentId: parsed.data.commentId,
          taskId: parsed.data.taskId,
          projectId: parsed.data.projectId,
          authorId: parsed.data.authorId,
          eventType: envelope.eventType,
        },
      };
    }

    case 'attachment.uploaded': {
      const parsed = attachmentUploadedPayloadSchema.safeParse(envelope.payload);
      if (!parsed.success) {
        throw new UnrecoverableError('Malformed attachment.uploaded event payload');
      }
      if (parsed.data.organizationId !== envelope.organizationId) {
        throw new UnrecoverableError('Organization ID mismatch in attachment.uploaded payload');
      }
      return {
        taskId: parsed.data.taskId,
        actorId: parsed.data.uploadedById,
        type: 'ATTACHMENT_ADDED',
        buildMessage: (taskTitle) => ({
          title: 'New attachment uploaded',
          body: `File "${parsed.data.fileName}" was attached to task "${taskTitle}".`,
        }),
        metadata: {
          attachmentId: parsed.data.attachmentId,
          taskId: parsed.data.taskId,
          projectId: parsed.data.projectId,
          uploadedById: parsed.data.uploadedById,
          fileName: parsed.data.fileName,
          eventType: envelope.eventType,
        },
      };
    }

    default:
      return null;
  }
}

const SUPPORTED_NOTIFICATION_EVENTS = new Set<string>([
  'task.created',
  'task.assigned',
  'task.status_changed',
  'comment.created',
  'attachment.uploaded',
]);

export class DomainEventProcessor {
  private readonly repo: WorkerNotificationRepository;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly logger?: Logger,
    repo?: WorkerNotificationRepository,
  ) {
    this.repo = repo ?? new WorkerNotificationRepository();
  }

  /**
   * Validates, authorizes (via live PostgreSQL tenant & membership checks),
   * and idempotently persists notifications for a single domain event.
   */
  public async processEvent(rawEnvelope: unknown): Promise<DomainEventProcessResult> {
    const parsedEnvelope = outboxJobEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsedEnvelope.success) {
      throw new UnrecoverableError('Malformed outbox event envelope');
    }
    const envelope = parsedEnvelope.data;

    if (NON_NOTIFICATION_EVENT_TYPES.has(envelope.eventType)) {
      return { status: 'NO_ACTION', createdCount: 0, duplicateCount: 0 };
    }

    if (!SUPPORTED_NOTIFICATION_EVENTS.has(envelope.eventType)) {
      this.logger?.warn(
        {
          organizationId: envelope.organizationId,
          outboxEventId: envelope.outboxEventId,
          eventType: envelope.eventType,
          correlationId: envelope.correlationId,
        },
        'Ignoring unsupported domain event type',
      );
      return { status: 'IGNORED_UNSUPPORTED', createdCount: 0, duplicateCount: 0 };
    }

    const intent = parseIntent(envelope);
    if (!intent) {
      return { status: 'NO_ACTION', createdCount: 0, duplicateCount: 0 };
    }

    return this.db.withTenantTx(envelope.organizationId, async (client) => {
      // Never trust payload task/recipient IDs blindly: verify task belongs to org
      const taskCtx = await this.repo.findTaskContext(
        client,
        envelope.organizationId,
        intent.taskId,
      );
      if (!taskCtx) {
        return { status: 'SKIPPED_RESOURCE_MISSING', createdCount: 0, duplicateCount: 0 };
      }

      const recipientUserId =
        intent.explicitRecipientId !== undefined ? intent.explicitRecipientId : taskCtx.assignee_id;

      // Do not notify if unassigned or if actor is notifying themselves
      if (!recipientUserId || recipientUserId === intent.actorId) {
        return { status: 'NO_ACTION', createdCount: 0, duplicateCount: 0 };
      }

      // Verify recipient holds an active membership in this exact organization
      const activeMember = await this.repo.isActiveOrgMember(
        client,
        envelope.organizationId,
        recipientUserId,
      );
      if (!activeMember) {
        this.logger?.warn(
          {
            organizationId: envelope.organizationId,
            outboxEventId: envelope.outboxEventId,
            eventType: envelope.eventType,
            correlationId: envelope.correlationId,
          },
          'Skipping notification for inactive or cross-organization recipient',
        );
        return { status: 'SKIPPED_INVALID_RECIPIENT', createdCount: 0, duplicateCount: 0 };
      }

      const { title, body } = intent.buildMessage(taskCtx.title);
      const deliveryIdempotencyKey = `in_app:${envelope.idempotencyKey}:${recipientUserId}`;

      const result = await this.repo.createNotificationIdempotently(client, {
        organizationId: envelope.organizationId,
        recipientUserId,
        idempotencyKey: deliveryIdempotencyKey,
        type: intent.type,
        title,
        body,
        metadata: intent.metadata,
      });

      if (!result.created) {
        return { status: 'DUPLICATE', createdCount: 0, duplicateCount: 1 };
      }

      return { status: 'PROCESSED', createdCount: 1, duplicateCount: 0 };
    });
  }
}

export interface CreateDomainEventWorkerOptions {
  redisUrl: string;
  queuePrefix: string;
  concurrency?: number;
  processor: DomainEventProcessor;
  dlqPublisher?: OutboxQueuePublisher;
  logger?: Logger;
}

export function createDomainEventWorker(
  options: CreateDomainEventWorkerOptions,
): Worker<OutboxJobPayload, DomainEventProcessResult> {
  const connection = buildRedisConnectionOptions(options.redisUrl);

  const worker = new Worker<OutboxJobPayload, DomainEventProcessResult>(
    QUEUE_NAMES.DOMAIN_EVENTS,
    async (job: Job<OutboxJobPayload>) => options.processor.processEvent(job.data),
    {
      connection,
      prefix: options.queuePrefix,
      concurrency: options.concurrency ?? 5,
    },
  );

  worker.on('failed', async (job, err) => {
    const isUnrecoverable = err instanceof UnrecoverableError;
    const maxAttempts = job?.opts.attempts ?? 1;
    const attemptsMade = job?.attemptsMade ?? 1;
    const isExhausted = isUnrecoverable || attemptsMade >= maxAttempts;

    options.logger?.warn(
      {
        jobId: job?.id,
        eventType: job?.data?.eventType,
        organizationId: job?.data?.organizationId,
        correlationId: job?.data?.correlationId,
        attemptsMade,
        isUnrecoverable,
        error: err.message.slice(0, 300),
      },
      'Domain event consumer job failed',
    );

    if (isExhausted && job?.data && options.dlqPublisher) {
      try {
        const safeKey =
          typeof job.data.idempotencyKey === 'string' && job.data.idempotencyKey.length > 0
            ? job.data.idempotencyKey
            : `poison:${job.id ?? 'unknown'}`;
        await options.dlqPublisher.publishDeadLetter({
          ...job.data,
          idempotencyKey: safeKey,
          attempts: attemptsMade,
          lastError: err.message.slice(0, 500),
          deadLetteredAt: new Date().toISOString(),
        });
      } catch (dlqErr) {
        options.logger?.error(
          {
            jobId: job.id,
            error: dlqErr instanceof Error ? dlqErr.message.slice(0, 300) : String(dlqErr),
          },
          'Failed to route failed consumer job to DLQ',
        );
      }
    }
  });

  return worker;
}
