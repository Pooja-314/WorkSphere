import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { QueueEvents } from 'bullmq';
import { parseWorkerEnv } from '../../src/config/env.js';
import { createWorkerLogger } from '../../src/lib/logger.js';
import { WorkerDbClient } from '../../src/db/workerDb.js';
import {
  buildRedisConnectionOptions,
  createWorkerQueues,
  QUEUE_NAMES,
  type OutboxJobPayload,
  type WorkerQueues,
} from '../../src/queues/bullmq.js';
import { evaluateWorkflowConditions } from '../../src/workflows/workflow.evaluator.js';
import { LocalSmtpWorkerMailer } from '../../src/workflows/workflow.mailer.js';
import { createWorkflowWorker, WorkflowProcessor } from '../../src/workflows/workflow.processor.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
  projects: {
    alphaLaunch: '40000000-0000-4000-8000-000000000001',
  },
} as const;

describe('Phase 4C — Live PostgreSQL, Redis & Mailpit Workflow Automation Suite', () => {
  const queuePrefix = `ws_t4c_${crypto.randomBytes(4).toString('hex')}`;
  const env = parseWorkerEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    BULLMQ_QUEUE_PREFIX: queuePrefix,
  });
  const logger = createWorkerLogger('silent', 'test');

  let db: WorkerDbClient;
  let queues: WorkerQueues;
  let wfQueueEvents: QueueEvents;
  let smtpMailer: LocalSmtpWorkerMailer;

  const cleanupRuleIds: string[] = [];

  beforeAll(async () => {
    const dbUrl = new URL(env.DATABASE_URL);
    if (
      (dbUrl.hostname !== '127.0.0.1' && dbUrl.hostname !== 'localhost') ||
      (dbUrl.port || '5432') !== '5432' ||
      dbUrl.pathname !== '/worksphere'
    ) {
      throw new Error('REFUSED: Phase 4C worker tests only target local 127.0.0.1:5432/worksphere');
    }

    db = new WorkerDbClient(env.DATABASE_URL);
    queues = createWorkerQueues(env.REDIS_URL, queuePrefix);
    wfQueueEvents = new QueueEvents(QUEUE_NAMES.WORKFLOWS, {
      connection: buildRedisConnectionOptions(env.REDIS_URL),
      prefix: queuePrefix,
    });
    smtpMailer = new LocalSmtpWorkerMailer(env.SMTP_HOST, env.SMTP_PORT, env.EMAIL_FROM);

    await db.ping();
    expect(await queues.ping()).toBe('PONG');
    await wfQueueEvents.waitUntilReady();
  });

  afterAll(async () => {
    await db
      .withTenantTx(IDS.orgs.alpha, async (client) => {
        for (const id of cleanupRuleIds) {
          await client.query(`DELETE FROM public.workflow_rules WHERE id = $1`, [id]);
        }
      })
      .catch(() => undefined);

    await wfQueueEvents.close().catch(() => undefined);
    await queues.domainEvents.obliterate({ force: true }).catch(() => undefined);
    await queues.workflows.obliterate({ force: true }).catch(() => undefined);
    await queues.deadLetter.obliterate({ force: true }).catch(() => undefined);
    await queues.close();
    await db.close();
  });

  it('evaluates structured JSON workflow conditions deterministically and fails closed on malformed rules', () => {
    const ctx = {
      status: 'TODO',
      priority: 'URGENT',
      projectId: IDS.projects.alphaLaunch,
      assigneeId: null,
      newStatus: 'BLOCKED',
      previousStatus: 'IN_PROGRESS',
    };

    expect(
      evaluateWorkflowConditions(
        {
          match: 'ALL',
          rules: [
            { field: 'priority', operator: 'eq', value: 'URGENT' },
            { field: 'assigneeId', operator: 'is_null' },
            { field: 'newStatus', operator: 'in', value: ['BLOCKED', 'DONE'] },
          ],
        },
        ctx,
      ),
    ).toBe(true);

    expect(
      evaluateWorkflowConditions(
        {
          match: 'ANY',
          rules: [
            { field: 'priority', operator: 'eq', value: 'LOW' },
            { field: 'previousStatus', operator: 'eq', value: 'IN_PROGRESS' },
          ],
        },
        ctx,
      ),
    ).toBe(true);

    // Malformed / disallowed field fails closed
    expect(
      evaluateWorkflowConditions(
        { match: 'ALL', rules: [{ field: 'evil_js', operator: 'eq', value: '1' }] },
        ctx,
      ),
    ).toBe(false);
  });

  it('executes ASSIGN_USER and SEND_NOTIFICATION (with live Mailpit email) via BullMQ, prevents loops, and deduplicates concurrent executions', async () => {
    // Seed a dedicated task for workflow actions
    const taskId = await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO public.tasks (organization_id, project_id, title, status, priority, version, updated_at)
         VALUES ($1, $2, 'Workflow Automated Task', 'TODO', 'URGENT', 1, now())
         RETURNING id`,
        [IDS.orgs.alpha, IDS.projects.alphaLaunch],
      );
      return res.rows[0]!.id;
    });

    // Create 2 active rules on TASK_CREATED:
    //  Rule 1: ASSIGN_USER -> alphaMember + IN_PROGRESS
    //  Rule 2: SEND_NOTIFICATION -> alphaOwner + live Mailpit email
    const [assignRuleId, notifyRuleId] = await db.withTenantTx(IDS.orgs.alpha, async (client) => {
      const r1 = await client.query<{ id: string }>(
        `INSERT INTO public.workflow_rules (
           organization_id, name, trigger_type, conditions, action_type, action_config, is_active, updated_at
         )
         VALUES ($1, 'WF Auto Assign', 'TASK_CREATED', $2::jsonb, 'ASSIGN_USER', $3::jsonb, true, now())
         RETURNING id`,
        [
          IDS.orgs.alpha,
          JSON.stringify({
            match: 'ALL',
            rules: [{ field: 'priority', operator: 'eq', value: 'URGENT' }],
          }),
          JSON.stringify({ assigneeId: IDS.users.alphaMember, updateStatus: 'IN_PROGRESS' }),
        ],
      );
      const r2 = await client.query<{ id: string }>(
        `INSERT INTO public.workflow_rules (
           organization_id, name, trigger_type, conditions, action_type, action_config, is_active, updated_at
         )
         VALUES ($1, 'WF Urgent Alert Email', 'TASK_CREATED', $2::jsonb, 'SEND_NOTIFICATION', $3::jsonb, true, now())
         RETURNING id`,
        [
          IDS.orgs.alpha,
          JSON.stringify({
            match: 'ALL',
            rules: [{ field: 'priority', operator: 'eq', value: 'URGENT' }],
          }),
          JSON.stringify({
            recipientUserId: IDS.users.alphaOwner,
            notifyAssignee: false,
            title: 'Urgent Task Escalation',
            body: 'An urgent task was created and requires attention.',
            sendEmail: true,
          }),
        ],
      );
      return [r1.rows[0]!.id, r2.rows[0]!.id] as const;
    });
    cleanupRuleIds.push(assignRuleId, notifyRuleId);

    const workflowProcessor = new WorkflowProcessor(db, smtpMailer, logger);
    const wfWorker = createWorkflowWorker({
      redisUrl: env.REDIS_URL,
      queuePrefix,
      processor: workflowProcessor,
      dlqPublisher: queues,
      logger,
    });
    await wfWorker.waitUntilReady();

    try {
      const idempotencyKey = `test4c.task.created:${taskId}:v1`;
      const envelope: OutboxJobPayload = {
        outboxEventId: crypto.randomUUID(),
        organizationId: IDS.orgs.alpha,
        eventType: 'task.created',
        aggregateType: 'task',
        aggregateId: taskId,
        payload: {
          taskId,
          projectId: IDS.projects.alphaLaunch,
          organizationId: IDS.orgs.alpha,
          actorId: IDS.users.alphaPm,
          version: 1,
          title: 'Workflow Automated Task',
          status: 'TODO',
          priority: 'URGENT',
        },
        correlationId: `req-wf-${crypto.randomUUID()}`,
        idempotencyKey,
        createdAt: new Date().toISOString(),
      };

      // Dispatch through live BullMQ workflows queue
      const wfJobId = await queues.publishWorkflowEvent!(envelope);
      const wfJob = await queues.workflows.getJob(wfJobId);
      const result = await wfJob!.waitUntilFinished(wfQueueEvents, 15_000);

      expect(result.status).toBe('PROCESSED');
      expect(result.executedCount).toBe(2);
      expect(result.failedCount).toBe(0);

      // Verify ASSIGN_USER updated task + bumped version + did NOT emit recursive outbox row
      await db.withTenantTx(IDS.orgs.alpha, async (client) => {
        const taskRes = await client.query<{
          assignee_id: string;
          status: string;
          version: number;
        }>(`SELECT assignee_id, status, version FROM public.tasks WHERE id = $1`, [taskId]);
        expect(taskRes.rows[0]?.assignee_id).toBe(IDS.users.alphaMember);
        expect(taskRes.rows[0]?.status).toBe('IN_PROGRESS');
        expect(taskRes.rows[0]?.version).toBe(2);

        const outboxRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.outbox_events WHERE aggregate_id = $1`,
          [taskId],
        );
        expect(Number.parseInt(outboxRes.rows[0]?.count ?? '0', 10)).toBe(0);

        // Verify EMAIL delivery was marked SENT via live local Mailpit
        const emailDeliv = await client.query<{ status: string; attempts: number }>(
          `SELECT status, attempts FROM public.notification_deliveries
           WHERE organization_id = $1 AND idempotency_key = $2`,
          [IDS.orgs.alpha, `wf_email:${notifyRuleId}:${idempotencyKey}:${IDS.users.alphaOwner}`],
        );
        expect(emailDeliv.rows).toHaveLength(1);
        expect(emailDeliv.rows[0]?.status).toBe('SENT');
        expect(emailDeliv.rows[0]?.attempts).toBe(1);
      });

      // Concurrent duplicate replay (4 parallel calls) -> ZERO extra executions or version bumps!
      const dupResults = await Promise.all([
        workflowProcessor.processEvent(envelope),
        workflowProcessor.processEvent(envelope),
        workflowProcessor.processEvent(envelope),
        workflowProcessor.processEvent(envelope),
      ]);
      for (const dr of dupResults) {
        expect(dr.executedCount).toBe(0);
        expect(dr.duplicateCount).toBe(2);
      }

      // Loop prevention guard: workflow-sourced event is strictly skipped
      const loopResult = await workflowProcessor.processEvent({
        ...envelope,
        idempotencyKey: `loop:${crypto.randomUUID()}`,
        payload: { ...envelope.payload, source: 'workflow' },
      });
      expect(loopResult.status).toBe('SKIPPED_LOOP_GUARD');
      expect(loopResult.executedCount).toBe(0);
    } finally {
      await wfWorker.close();
    }
  });
});
