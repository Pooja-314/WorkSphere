import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { WorkerDbClient } from '../db/workerDb.js';
import {
  buildRedisConnectionOptions,
  QUEUE_NAMES,
  type OutboxJobPayload,
  type OutboxQueuePublisher,
} from '../queues/bullmq.js';
import { outboxJobEnvelopeSchema } from '../consumers/event.schemas.js';
import { WorkerNotificationRepository } from '../consumers/notification.repository.js';
import { evaluateWorkflowConditions } from './workflow.evaluator.js';
import type { WorkerMailer } from './workflow.mailer.js';
import type { SsrfValidationOptions } from '../webhooks/ssrfGuard.js';
import { sendSignedWebhookRequest } from '../webhooks/webhook.http.js';
import {
  WorkerWorkflowRepository,
  type ActiveWorkflowRuleRow,
  type WorkflowTriggerType,
} from './workflow.repository.js';

const MAX_RULES_PER_EVENT = 20;

const EVENT_TO_TRIGGER: Readonly<Record<string, WorkflowTriggerType>> = {
  'task.created': 'TASK_CREATED',
  'task.status_changed': 'TASK_STATUS_CHANGED',
  'task.overdue': 'TASK_OVERDUE',
};

const assignUserActionSchema = z.object({
  assigneeId: z.string().uuid(),
  updateStatus: z.enum(['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'BLOCKED']).optional(),
});

const sendNotificationActionSchema = z.object({
  recipientUserId: z.string().uuid().optional(),
  notifyAssignee: z.boolean().default(false),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(2000),
  sendEmail: z.boolean().default(false),
});

const dispatchWebhookActionSchema = z.object({
  targetUrl: z.string().url(),
  eventName: z.string().min(1).max(100),
});

/** RFC 2606 documentation hosts. The old rule form saved one of these for every webhook rule. */
const PLACEHOLDER_HOST = /(^|\.)example\.(com|net|org)$/i;

const WEBHOOK_NOT_AUTHORIZED =
  'This rule is off, was changed, or the person who set its address can no longer manage webhooks';

export interface WorkflowWebhookOptions {
  timeoutMs: number;
  ssrfOptions?: SsrfValidationOptions;
}

export interface WorkflowProcessResult {
  status: 'PROCESSED' | 'NO_TRIGGER' | 'SKIPPED_LOOP_GUARD' | 'SKIPPED_RESOURCE_MISSING';
  evaluatedRules: number;
  executedCount: number;
  duplicateCount: number;
  failedCount: number;
}

export class WorkflowProcessor {
  private readonly workflowRepo: WorkerWorkflowRepository;
  private readonly notifRepo: WorkerNotificationRepository;

  constructor(
    private readonly db: WorkerDbClient,
    private readonly mailer: WorkerMailer,
    private readonly logger?: Logger,
    workflowRepo?: WorkerWorkflowRepository,
    notifRepo?: WorkerNotificationRepository,
    private readonly webhookOptions: WorkflowWebhookOptions = { timeoutMs: 5000 },
  ) {
    this.workflowRepo = workflowRepo ?? new WorkerWorkflowRepository();
    this.notifRepo = notifRepo ?? new WorkerNotificationRepository();
  }

  public async processEvent(rawEnvelope: unknown): Promise<WorkflowProcessResult> {
    const parsedEnvelope = outboxJobEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsedEnvelope.success) {
      throw new UnrecoverableError('Malformed workflow event envelope');
    }
    const envelope = parsedEnvelope.data;

    // Loop prevention guard: never re-trigger workflows from workflow-sourced events
    if (envelope.payload.source === 'workflow') {
      return {
        status: 'SKIPPED_LOOP_GUARD',
        evaluatedRules: 0,
        executedCount: 0,
        duplicateCount: 0,
        failedCount: 0,
      };
    }

    const triggerType = EVENT_TO_TRIGGER[envelope.eventType];
    if (!triggerType) {
      return {
        status: 'NO_TRIGGER',
        evaluatedRules: 0,
        executedCount: 0,
        duplicateCount: 0,
        failedCount: 0,
      };
    }

    const taskId = typeof envelope.payload.taskId === 'string' ? envelope.payload.taskId : null;
    if (!taskId) {
      throw new UnrecoverableError('Workflow trigger event missing taskId');
    }

    const payloadOrgId = envelope.payload.organizationId;
    if (typeof payloadOrgId === 'string' && payloadOrgId !== envelope.organizationId) {
      throw new UnrecoverableError('Organization ID mismatch in workflow event payload');
    }

    // Load active rules + authoritative task context inside tenant-scoped read tx
    const snapshot = await this.db.withTenantTx(envelope.organizationId, async (client) => {
      const task = await this.workflowRepo.findTaskFullContext(
        client,
        envelope.organizationId,
        taskId,
      );
      if (!task) {
        return null;
      }
      const rules = await this.workflowRepo.listActiveRulesByTrigger(
        client,
        envelope.organizationId,
        triggerType,
        MAX_RULES_PER_EVENT,
      );
      return { task, rules };
    });

    if (!snapshot) {
      return {
        status: 'SKIPPED_RESOURCE_MISSING',
        evaluatedRules: 0,
        executedCount: 0,
        duplicateCount: 0,
        failedCount: 0,
      };
    }

    const oldValues =
      typeof envelope.payload.oldValues === 'object' && envelope.payload.oldValues !== null
        ? (envelope.payload.oldValues as Record<string, unknown>)
        : {};
    const newValues =
      typeof envelope.payload.newValues === 'object' && envelope.payload.newValues !== null
        ? (envelope.payload.newValues as Record<string, unknown>)
        : {};

    const conditionContext = {
      status: snapshot.task.status,
      priority: snapshot.task.priority,
      projectId: snapshot.task.project_id,
      assigneeId: snapshot.task.assignee_id,
      newStatus: typeof newValues.status === 'string' ? newValues.status : snapshot.task.status,
      previousStatus: typeof oldValues.status === 'string' ? oldValues.status : null,
    };

    let executedCount = 0;
    let duplicateCount = 0;
    let failedCount = 0;

    for (const rule of snapshot.rules) {
      const matches = evaluateWorkflowConditions(rule.conditions, conditionContext);
      if (!matches) {
        continue;
      }

      const outcome = await this.executeSingleRule(envelope, rule, taskId);
      if (outcome === 'EXECUTED') executedCount++;
      else if (outcome === 'DUPLICATE') duplicateCount++;
      else failedCount++;
    }

    return {
      status: 'PROCESSED',
      evaluatedRules: snapshot.rules.length,
      executedCount,
      duplicateCount,
      failedCount,
    };
  }

  private async executeSingleRule(
    envelope: OutboxJobPayload,
    rule: ActiveWorkflowRuleRow,
    taskId: string,
  ): Promise<'EXECUTED' | 'DUPLICATE' | 'FAILED'> {
    const triggerEventId = envelope.idempotencyKey;
    const actorId =
      typeof envelope.payload.actorId === 'string'
        ? envelope.payload.actorId
        : typeof envelope.payload.authorId === 'string'
          ? envelope.payload.authorId
          : null;

    // Sent after the transaction commits so a slow receiver never holds a database lock
    let pendingWebhook: { targetUrl: string; eventName: string; body: string } | null = null;
    let pendingEmail: {
      userId: string;
      to: string;
      subject: string;
      text: string;
      deliveryId: string;
    } | null = null;
    let executionId: string | null = null;

    const txResult = await this.db.withTenantTx(envelope.organizationId, async (client) => {
      await this.workflowRepo.lockExecutionKey(
        client,
        envelope.organizationId,
        rule.id,
        triggerEventId,
      );

      const existing = await this.workflowRepo.findExistingExecution(
        client,
        envelope.organizationId,
        rule.id,
        triggerEventId,
      );
      if (existing && (existing.status === 'SUCCEEDED' || existing.status === 'RUNNING')) {
        return 'DUPLICATE' as const;
      }

      executionId = await this.workflowRepo.createExecutionPending(
        client,
        envelope.organizationId,
        rule.id,
        triggerEventId,
      );
      await this.workflowRepo.markExecutionRunning(client, envelope.organizationId, executionId);

      try {
        if (rule.action_type === 'ASSIGN_USER') {
          const cfg = assignUserActionSchema.parse(rule.action_config);
          const member = await this.workflowRepo.findActiveMemberWithEmail(
            client,
            envelope.organizationId,
            cfg.assigneeId,
          );
          if (!member) {
            throw new Error('Workflow ASSIGN_USER target is not an active organization member');
          }

          const effectiveActorId = actorId ?? cfg.assigneeId;
          await this.workflowRepo.applyAssignUserAction(client, {
            organizationId: envelope.organizationId,
            taskId,
            assigneeId: cfg.assigneeId,
            updateStatus: cfg.updateStatus,
            actorId: effectiveActorId,
            workflowRuleId: rule.id,
            correlationId: envelope.correlationId,
          });
        } else if (rule.action_type === 'SEND_NOTIFICATION') {
          const cfg = sendNotificationActionSchema.parse(rule.action_config);
          const task = await this.workflowRepo.findTaskFullContext(
            client,
            envelope.organizationId,
            taskId,
          );
          const targetUserId =
            cfg.recipientUserId ?? (cfg.notifyAssignee ? task?.assignee_id : null);
          if (!targetUserId) {
            throw new Error('No eligible recipient resolved for workflow SEND_NOTIFICATION');
          }

          const member = await this.workflowRepo.findActiveMemberWithEmail(
            client,
            envelope.organizationId,
            targetUserId,
          );
          if (!member) {
            throw new Error('Workflow notification recipient is not an active organization member');
          }

          const notifResult = await this.notifRepo.createNotificationIdempotently(client, {
            organizationId: envelope.organizationId,
            recipientUserId: member.id,
            idempotencyKey: `wf_notif:${rule.id}:${triggerEventId}:${member.id}`,
            type: 'WORKFLOW_NOTIFICATION',
            title: cfg.title,
            body: cfg.body,
            metadata: {
              workflowRuleId: rule.id,
              taskId,
              triggerEventId,
            },
          });

          if (cfg.sendEmail && notifResult.notificationId) {
            const emailDeliveryId = await this.workflowRepo.reserveEmailDeliveryIdempotently(
              client,
              envelope.organizationId,
              notifResult.notificationId,
              `wf_email:${rule.id}:${triggerEventId}:${member.id}`,
            );
            if (emailDeliveryId) {
              pendingEmail = {
                userId: member.id,
                to: member.email,
                subject: cfg.title,
                text: cfg.body,
                deliveryId: emailDeliveryId,
              };
            }
          }
        } else if (rule.action_type === 'DISPATCH_WEBHOOK') {
          const cfg = dispatchWebhookActionSchema.parse(rule.action_config);
          if (PLACEHOLDER_HOST.test(new URL(cfg.targetUrl).hostname)) {
            throw new Error('Set a webhook address for this rule. It still has a placeholder.');
          }
          const allowed = await this.workflowRepo.mayDispatchWebhook(
            client,
            envelope.organizationId,
            rule.id,
            cfg.targetUrl,
          );
          if (!allowed) {
            throw new Error(WEBHOOK_NOT_AUTHORIZED);
          }
          const task = await this.workflowRepo.findTaskFullContext(
            client,
            envelope.organizationId,
            taskId,
          );
          if (!task) {
            throw new Error('Task no longer exists');
          }
          pendingWebhook = {
            targetUrl: cfg.targetUrl,
            eventName: cfg.eventName,
            body: JSON.stringify({
              event: cfg.eventName,
              organizationId: envelope.organizationId,
              workflowRuleId: rule.id,
              triggeredBy: envelope.eventType,
              occurredAt: envelope.createdAt,
              task: {
                id: task.id,
                projectId: task.project_id,
                title: task.title,
                status: task.status,
                priority: task.priority,
                assigneeId: task.assignee_id,
              },
            }),
          };
        }

        // With nothing left to send, mark SUCCEEDED atomically inside tx
        if (!pendingEmail && !pendingWebhook) {
          await this.workflowRepo.markExecutionSucceeded(
            client,
            envelope.organizationId,
            executionId,
          );
        }

        return 'EXECUTED' as const;
      } catch (err) {
        const safeErr =
          err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);
        await this.workflowRepo.markExecutionFailed(
          client,
          envelope.organizationId,
          executionId,
          safeErr,
        );
        this.logger?.warn(
          {
            organizationId: envelope.organizationId,
            workflowRuleId: rule.id,
            executionId,
            error: safeErr,
          },
          'Workflow rule execution failed',
        );
        return 'FAILED' as const;
      }
    });

    if (txResult === 'EXECUTED' && pendingWebhook && executionId) {
      return this.sendRuleWebhook(envelope.organizationId, rule.id, executionId, pendingWebhook);
    }

    if (txResult !== 'EXECUTED' || !pendingEmail || !executionId) {
      return txResult;
    }

    // Deliver email via local Mailpit outside the DB lock, then finalize delivery & execution
    const emailToSend = pendingEmail as {
      userId: string;
      to: string;
      subject: string;
      text: string;
      deliveryId: string;
    };
    try {
      const stillMember = await this.db.withTenantTx(envelope.organizationId, (client) =>
        this.workflowRepo.findActiveMemberWithEmail(
          client,
          envelope.organizationId,
          emailToSend.userId,
        ),
      );
      if (!stillMember) {
        throw new Error('Workflow notification recipient is not an active organization member');
      }
      await this.mailer.send({
        to: emailToSend.to,
        subject: emailToSend.subject,
        text: emailToSend.text,
      });

      await this.db.withTenantTx(envelope.organizationId, async (client) => {
        await this.workflowRepo.markEmailDeliverySent(
          client,
          envelope.organizationId,
          emailToSend.deliveryId,
        );
        await this.workflowRepo.markExecutionSucceeded(
          client,
          envelope.organizationId,
          executionId!,
        );
      });
      return 'EXECUTED';
    } catch (smtpErr) {
      const safeErr =
        smtpErr instanceof Error ? smtpErr.message.slice(0, 500) : String(smtpErr).slice(0, 500);
      await this.db.withTenantTx(envelope.organizationId, async (client) => {
        await this.workflowRepo.markExecutionFailed(
          client,
          envelope.organizationId,
          executionId!,
          safeErr,
        );
      });
      return 'FAILED';
    }
  }

  /** One attempt, with the same DNS pinning and private-address checks as endpoint deliveries. */
  private async sendRuleWebhook(
    organizationId: string,
    ruleId: string,
    executionId: string,
    webhook: { targetUrl: string; eventName: string; body: string },
  ): Promise<'EXECUTED' | 'FAILED'> {
    let failure: string | null = null;
    try {
      const response = await sendSignedWebhookRequest({
        url: webhook.targetUrl,
        body: webhook.body,
        headers: { 'X-WorkSphere-Event': webhook.eventName, 'X-WorkSphere-Delivery': executionId },
        ...this.webhookOptions,
        beforeSend: async () => {
          const allowed = await this.db.withTenantTx(organizationId, (client) =>
            this.workflowRepo.mayDispatchWebhook(client, organizationId, ruleId, webhook.targetUrl),
          );
          if (!allowed) {
            throw new Error(WEBHOOK_NOT_AUTHORIZED);
          }
        },
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        failure = `Webhook receiver returned HTTP ${response.statusCode}`;
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : 'Webhook request failed';
    }

    await this.db.withTenantTx(organizationId, (client) =>
      failure === null
        ? this.workflowRepo.markExecutionSucceeded(client, organizationId, executionId)
        : this.workflowRepo.markExecutionFailed(client, organizationId, executionId, failure),
    );
    return failure === null ? 'EXECUTED' : 'FAILED';
  }
}

export interface CreateWorkflowWorkerOptions {
  redisUrl: string;
  queuePrefix: string;
  concurrency?: number;
  processor: WorkflowProcessor;
  dlqPublisher?: OutboxQueuePublisher;
  logger?: Logger;
}

export function createWorkflowWorker(
  options: CreateWorkflowWorkerOptions,
): Worker<OutboxJobPayload, WorkflowProcessResult> {
  const connection = buildRedisConnectionOptions(options.redisUrl);

  const worker = new Worker<OutboxJobPayload, WorkflowProcessResult>(
    QUEUE_NAMES.WORKFLOWS,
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
      'Workflow consumer job failed',
    );

    if ((isUnrecoverable || attemptsMade >= maxAttempts) && job?.data && options.dlqPublisher) {
      try {
        const safeKey =
          typeof job.data.idempotencyKey === 'string' && job.data.idempotencyKey.length > 0
            ? `wf:${job.data.idempotencyKey}`
            : `wf_poison:${job.id ?? 'unknown'}`;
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
          'Failed to route failed workflow job to DLQ',
        );
      }
    }
  });

  return worker;
}
