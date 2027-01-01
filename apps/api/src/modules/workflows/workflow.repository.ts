import type { PoolClient } from 'pg';
import type {
  ListWorkflowExecutionsQuery,
  ListWorkflowsQuery,
  WorkflowActionType,
  WorkflowExecutionDto,
  WorkflowExecutionStatus,
  WorkflowRuleDto,
  WorkflowTriggerType,
} from './workflow.schemas.js';

export interface WorkflowRuleRow {
  id: string;
  organization_id: string;
  name: string;
  trigger_type: WorkflowTriggerType;
  conditions: Record<string, unknown>;
  action_type: WorkflowActionType;
  action_config: Record<string, unknown>;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface WorkflowExecutionRow {
  id: string;
  organization_id: string;
  workflow_rule_id: string;
  trigger_event_id: string;
  status: WorkflowExecutionStatus;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

export function toWorkflowRuleDto(row: WorkflowRuleRow): WorkflowRuleDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    triggerType: row.trigger_type,
    conditions: row.conditions,
    actionType: row.action_type,
    actionConfig: row.action_config,
    isActive: row.is_active,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toWorkflowExecutionDto(row: WorkflowExecutionRow): WorkflowExecutionDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    workflowRuleId: row.workflow_rule_id,
    triggerEventId: row.trigger_event_id,
    status: row.status,
    errorMessage: row.error_message,
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

const RULE_COLUMNS = `
  id, organization_id, name, trigger_type, conditions,
  action_type, action_config, is_active, created_at, updated_at
`;

export class WorkflowRepository {
  public async userHasActiveOrgMembership(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.memberships m
         JOIN public.users u ON u.id = m.user_id
         WHERE m.organization_id = $1
           AND m.user_id = $2
           AND u.is_active = true
       ) AS exists`,
      [organizationId, userId],
    );
    return res.rows[0]?.exists === true;
  }

  public async createRule(
    client: PoolClient,
    input: {
      organizationId: string;
      name: string;
      triggerType: WorkflowTriggerType;
      conditions: Record<string, unknown>;
      actionType: WorkflowActionType;
      actionConfig: Record<string, unknown>;
      isActive: boolean;
      authorizedById: string;
    },
  ): Promise<WorkflowRuleRow> {
    const res = await client.query<WorkflowRuleRow>(
      `INSERT INTO public.workflow_rules (
         organization_id, name, trigger_type, conditions,
         action_type, action_config, is_active, authorized_by_id, updated_at
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, now())
       RETURNING ${RULE_COLUMNS}`,
      [
        input.organizationId,
        input.name,
        input.triggerType,
        JSON.stringify(input.conditions),
        input.actionType,
        JSON.stringify(input.actionConfig),
        input.isActive,
        input.authorizedById,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to create workflow rule');
    }
    return row;
  }

  public async listRules(
    client: PoolClient,
    organizationId: string,
    query: ListWorkflowsQuery,
  ): Promise<{ rows: WorkflowRuleRow[]; total: number }> {
    const conditions = ['organization_id = $1'];
    const params: unknown[] = [organizationId];

    if (query.triggerType !== undefined) {
      params.push(query.triggerType);
      conditions.push(`trigger_type = $${params.length}`);
    }
    if (query.isActive !== undefined) {
      params.push(query.isActive);
      conditions.push(`is_active = $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');
    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.workflow_rules WHERE ${whereClause}`,
      params,
    );
    const total = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    const listParams = [...params, query.limit, query.offset];
    const rowsRes = await client.query<WorkflowRuleRow>(
      `SELECT ${RULE_COLUMNS}
       FROM public.workflow_rules
       WHERE ${whereClause}
       ORDER BY created_at DESC, id ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      listParams,
    );

    return { rows: rowsRes.rows, total };
  }

  public async findRuleById(
    client: PoolClient,
    organizationId: string,
    workflowId: string,
  ): Promise<WorkflowRuleRow | null> {
    const res = await client.query<WorkflowRuleRow>(
      `SELECT ${RULE_COLUMNS}
       FROM public.workflow_rules
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, workflowId],
    );
    return res.rows[0] ?? null;
  }

  /** Whoever changes the action or turns the rule back on becomes responsible for it. */
  public async updateRule(
    client: PoolClient,
    organizationId: string,
    workflowId: string,
    actorId: string,
    patch: {
      name?: string;
      conditions?: Record<string, unknown>;
      actionConfig?: Record<string, unknown>;
      isActive?: boolean;
    },
  ): Promise<WorkflowRuleRow | null> {
    const sets: string[] = [];
    const params: unknown[] = [organizationId, workflowId];

    if (patch.name !== undefined) {
      params.push(patch.name);
      sets.push(`name = $${params.length}`);
    }
    if (patch.conditions !== undefined) {
      params.push(JSON.stringify(patch.conditions));
      sets.push(`conditions = $${params.length}::jsonb`);
    }
    const takesOver: string[] = [];
    if (patch.actionConfig !== undefined) {
      params.push(JSON.stringify(patch.actionConfig));
      sets.push(`action_config = $${params.length}::jsonb`);
      takesOver.push(`action_config IS DISTINCT FROM $${params.length}::jsonb`);
    }
    if (patch.isActive !== undefined) {
      params.push(patch.isActive);
      sets.push(`is_active = $${params.length}`);
      if (patch.isActive) {
        takesOver.push('is_active = false');
      }
    }
    if (takesOver.length > 0) {
      params.push(actorId);
      sets.push(
        `authorized_by_id = CASE WHEN ${takesOver.join(' OR ')} THEN $${params.length}::uuid ELSE authorized_by_id END`,
      );
    }
    sets.push('updated_at = now()');

    const res = await client.query<WorkflowRuleRow>(
      `UPDATE public.workflow_rules
       SET ${sets.join(', ')}
       WHERE organization_id = $1 AND id = $2
       RETURNING ${RULE_COLUMNS}`,
      params,
    );
    return res.rows[0] ?? null;
  }

  public async deleteRule(
    client: PoolClient,
    organizationId: string,
    workflowId: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM public.workflow_rules
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, workflowId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async listExecutions(
    client: PoolClient,
    organizationId: string,
    workflowRuleId: string,
    query: ListWorkflowExecutionsQuery,
  ): Promise<{ rows: WorkflowExecutionRow[]; total: number }> {
    const conditions = ['organization_id = $1', 'workflow_rule_id = $2'];
    const params: unknown[] = [organizationId, workflowRuleId];

    if (query.status !== undefined) {
      params.push(query.status);
      conditions.push(`status = $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');
    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.workflow_executions WHERE ${whereClause}`,
      params,
    );
    const total = Number.parseInt(countRes.rows[0]?.count ?? '0', 10);

    const rowsRes = await client.query<WorkflowExecutionRow>(
      `SELECT id, organization_id, workflow_rule_id, trigger_event_id,
              status, error_message, started_at, completed_at, created_at
       FROM public.workflow_executions
       WHERE ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.limit, query.offset],
    );

    return { rows: rowsRes.rows, total };
  }

  public async writeAuditLog(
    client: PoolClient,
    input: {
      organizationId: string;
      actorId: string;
      action: string;
      resourceId: string;
      metadata: Record<string, unknown>;
      correlationId: string;
      ipAddress: string | null;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.audit_logs (
         organization_id, actor_id, action, resource_type, resource_id,
         metadata, correlation_id, ip_address
       )
       VALUES ($1, $2, $3, 'workflow_rule', $4, $5::jsonb, $6, $7)`,
      [
        input.organizationId,
        input.actorId,
        input.action,
        input.resourceId,
        JSON.stringify(input.metadata),
        input.correlationId,
        input.ipAddress,
      ],
    );
  }
}
