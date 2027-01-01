import type { PoolClient } from 'pg';
import { authorizerIsManagerSql } from '../webhooks/webhook.repository.js';

export type WorkflowTriggerType = 'TASK_CREATED' | 'TASK_STATUS_CHANGED' | 'TASK_OVERDUE';
export type WorkflowActionType = 'ASSIGN_USER' | 'SEND_NOTIFICATION' | 'DISPATCH_WEBHOOK';
export type WorkflowExecutionStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

export interface ActiveWorkflowRuleRow {
  id: string;
  organization_id: string;
  name: string;
  trigger_type: WorkflowTriggerType;
  conditions: Record<string, unknown>;
  action_type: WorkflowActionType;
  action_config: Record<string, unknown>;
}

export interface TaskFullContextRow {
  id: string;
  project_id: string;
  title: string;
  status: string;
  priority: string;
  assignee_id: string | null;
  version: number;
}

export class WorkerWorkflowRepository {
  public async listActiveRulesByTrigger(
    client: PoolClient,
    organizationId: string,
    triggerType: WorkflowTriggerType,
    limit = 20,
  ): Promise<ActiveWorkflowRuleRow[]> {
    const res = await client.query<ActiveWorkflowRuleRow>(
      `SELECT id, organization_id, name, trigger_type, conditions, action_type, action_config
       FROM public.workflow_rules
       WHERE organization_id = $1
         AND trigger_type = $2::public."WorkflowTriggerType"
         AND is_active = true
       ORDER BY created_at ASC, id ASC
       LIMIT $3`,
      [organizationId, triggerType, limit],
    );
    return res.rows;
  }

  /** The rule must still be on, still point here, and belong to someone who may manage webhooks. */
  public async mayDispatchWebhook(
    client: PoolClient,
    organizationId: string,
    workflowRuleId: string,
    targetUrl: string,
  ): Promise<boolean> {
    const res = await client.query(
      `SELECT 1
       FROM public.workflow_rules r
       WHERE r.organization_id = $1
         AND r.id = $2
         AND r.is_active = true
         AND r.action_config ->> 'targetUrl' = $3
         AND ${authorizerIsManagerSql('r')}`,
      [organizationId, workflowRuleId, targetUrl],
    );
    return res.rowCount === 1;
  }

  /**
   * Acquires a transaction-scoped advisory lock keyed on
   * `(organizationId, workflowRuleId, triggerEventId)` so concurrent BullMQ
   * deliveries cannot execute the same rule twice for the same trigger event.
   */
  public async lockExecutionKey(
    client: PoolClient,
    organizationId: string,
    workflowRuleId: string,
    triggerEventId: string,
  ): Promise<void> {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `wf_exec:${organizationId}:${workflowRuleId}:${triggerEventId}`,
    ]);
  }

  public async findExistingExecution(
    client: PoolClient,
    organizationId: string,
    workflowRuleId: string,
    triggerEventId: string,
  ): Promise<{ id: string; status: WorkflowExecutionStatus } | null> {
    const res = await client.query<{ id: string; status: WorkflowExecutionStatus }>(
      `SELECT id, status
       FROM public.workflow_executions
       WHERE organization_id = $1
         AND workflow_rule_id = $2
         AND trigger_event_id = $3
       ORDER BY created_at DESC
       LIMIT 1`,
      [organizationId, workflowRuleId, triggerEventId],
    );
    return res.rows[0] ?? null;
  }

  public async createExecutionPending(
    client: PoolClient,
    organizationId: string,
    workflowRuleId: string,
    triggerEventId: string,
  ): Promise<string> {
    const res = await client.query<{ id: string }>(
      `INSERT INTO public.workflow_executions (
         organization_id, workflow_rule_id, trigger_event_id, status
       )
       VALUES ($1, $2, $3, 'PENDING'::public."WorkflowExecutionStatus")
       RETURNING id`,
      [organizationId, workflowRuleId, triggerEventId],
    );
    return res.rows[0]!.id;
  }

  public async markExecutionRunning(
    client: PoolClient,
    organizationId: string,
    executionId: string,
  ): Promise<void> {
    await client.query(
      `UPDATE public.workflow_executions
       SET status = 'RUNNING'::public."WorkflowExecutionStatus",
           started_at = now()
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, executionId],
    );
  }

  public async markExecutionSucceeded(
    client: PoolClient,
    organizationId: string,
    executionId: string,
  ): Promise<void> {
    await client.query(
      `UPDATE public.workflow_executions
       SET status = 'SUCCEEDED'::public."WorkflowExecutionStatus",
           error_message = NULL,
           completed_at = now()
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, executionId],
    );
  }

  public async markExecutionFailed(
    client: PoolClient,
    organizationId: string,
    executionId: string,
    errorMessage: string,
  ): Promise<void> {
    await client.query(
      `UPDATE public.workflow_executions
       SET status = 'FAILED'::public."WorkflowExecutionStatus",
           error_message = $3,
           completed_at = now()
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, executionId, errorMessage.slice(0, 500)],
    );
  }

  public async findTaskFullContext(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<TaskFullContextRow | null> {
    const res = await client.query<TaskFullContextRow>(
      `SELECT id, project_id, title, status, priority, assignee_id, version
       FROM public.tasks
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, taskId],
    );
    return res.rows[0] ?? null;
  }

  public async findActiveMemberWithEmail(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<{ id: string; email: string } | null> {
    const res = await client.query<{ id: string; email: string }>(
      `SELECT u.id, u.email
       FROM public.memberships m
       JOIN public.users u ON u.id = m.user_id
       WHERE m.organization_id = $1
         AND m.user_id = $2
         AND u.is_active = true`,
      [organizationId, userId],
    );
    return res.rows[0] ?? null;
  }

  /**
   * Applies an `ASSIGN_USER` (and optional `updateStatus`) workflow action to a
   * task, bumping `version` atomically and recording `WORKFLOW_ACTION_APPLIED`
   * in `task_activities`. Intentionally does NOT insert a cascading outbox row
   * to prevent recursive workflow amplification loops.
   */
  public async applyAssignUserAction(
    client: PoolClient,
    input: {
      organizationId: string;
      taskId: string;
      assigneeId: string;
      updateStatus?: string;
      actorId: string;
      workflowRuleId: string;
      correlationId: string;
    },
  ): Promise<{ updated: boolean; newVersion: number | null }> {
    const before = await this.findTaskFullContext(client, input.organizationId, input.taskId);
    if (!before) {
      return { updated: false, newVersion: null };
    }

    const res = await client.query<{ version: number }>(
      `UPDATE public.tasks
       SET assignee_id = $3,
           status = COALESCE($4::public."TaskStatus", status),
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1
         AND id = $2
       RETURNING version`,
      [input.organizationId, input.taskId, input.assigneeId, input.updateStatus ?? null],
    );
    const newVersion = res.rows[0]?.version ?? null;
    if (newVersion === null) {
      return { updated: false, newVersion: null };
    }

    await client.query(
      `INSERT INTO public.task_activities (
         organization_id, task_id, actor_id, action,
         old_values, new_values, task_version, request_id
       )
       VALUES ($1, $2, $3, 'WORKFLOW_ACTION_APPLIED', $4::jsonb, $5::jsonb, $6, $7)`,
      [
        input.organizationId,
        input.taskId,
        input.actorId,
        JSON.stringify({ assigneeId: before.assignee_id, status: before.status }),
        JSON.stringify({
          assigneeId: input.assigneeId,
          status: input.updateStatus ?? before.status,
          workflowRuleId: input.workflowRuleId,
        }),
        newVersion,
        input.correlationId,
      ],
    );

    return { updated: true, newVersion };
  }

  public async reserveEmailDeliveryIdempotently(
    client: PoolClient,
    organizationId: string,
    notificationId: string,
    idempotencyKey: string,
  ): Promise<string | null> {
    const res = await client.query<{ id: string }>(
      `INSERT INTO public.notification_deliveries (
         organization_id, notification_id, idempotency_key,
         channel, status, attempts, updated_at
       )
       VALUES (
         $1, $2, $3,
         'EMAIL'::public."NotificationChannel",
         'PENDING'::public."DeliveryStatus",
         0, now()
       )
       ON CONFLICT (organization_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [organizationId, notificationId, idempotencyKey],
    );
    return res.rows[0]?.id ?? null;
  }

  public async markEmailDeliverySent(
    client: PoolClient,
    organizationId: string,
    deliveryId: string,
  ): Promise<void> {
    await client.query(
      `UPDATE public.notification_deliveries
       SET status = 'SENT'::public."DeliveryStatus",
           attempts = attempts + 1,
           sent_at = now(),
           updated_at = now()
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, deliveryId],
    );
  }
}
