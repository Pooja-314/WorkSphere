import type { PoolClient } from 'pg';
import { escapeLikePattern } from '../../db/like.js';
import type {
  ListTaskActivitiesQuery,
  ListOrgTasksQuery,
  TaskActivityDto,
  TaskDto,
  TaskPriority,
  TaskStatus,
} from './task.schemas.js';

export interface TaskRow {
  id: string;
  organization_id: string;
  project_id: string;
  milestone_id: string | null;
  parent_task_id: string | null;
  assignee_id: string | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface TaskActivityRow {
  id: string;
  organization_id: string;
  task_id: string;
  actor_id: string;
  action: string;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  task_version: number;
  request_id: string;
  created_at: Date;
}

export interface CreateTaskInput {
  organizationId: string;
  projectId: string;
  milestoneId: string | null;
  parentTaskId: string | null;
  assigneeId: string | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
}

export interface UpdateTaskPatch {
  title?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  milestoneId?: string | null;
  parentTaskId?: string | null;
  assigneeId?: string | null;
  dueDate?: string | null;
}

export interface InsertTaskActivityInput {
  organizationId: string;
  taskId: string;
  actorId: string;
  action: string;
  oldValues: Record<string, unknown> | null;
  newValues: Record<string, unknown> | null;
  taskVersion: number;
  requestId: string;
}

export interface InsertOutboxEventInput {
  organizationId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  correlationId: string;
  idempotencyKey: string;
}

export interface WriteTaskAuditLogInput {
  organizationId: string;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  metadata: Record<string, unknown>;
  correlationId: string;
  ipAddress: string | null;
}

export function toTaskDto(row: TaskRow): TaskDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    milestoneId: row.milestone_id,
    parentTaskId: row.parent_task_id,
    assigneeId: row.assignee_id,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    dueDate: row.due_date ? row.due_date.toISOString() : null,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toTaskActivityDto(row: TaskActivityRow): TaskActivityDto {
  return {
    id: row.id,
    organizationId: row.organization_id,
    taskId: row.task_id,
    actorId: row.actor_id,
    action: row.action,
    oldValues: row.old_values,
    newValues: row.new_values,
    taskVersion: row.task_version,
    requestId: row.request_id,
    createdAt: row.created_at.toISOString(),
  };
}

const TASK_SELECT_COLUMNS = `
  id, organization_id, project_id, milestone_id, parent_task_id, assignee_id,
  title, description, status, priority, due_date, version, created_at, updated_at
`;

/** Allowlisted columns: request input selects a key, never SQL text. Enums sort by declared order. */
const TASK_SORT_COLUMNS: Readonly<Record<ListOrgTasksQuery['sort'], string>> = {
  dueDate: 'due_date',
  priority: 'priority',
  status: 'status',
  title: 'lower(title)',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

export class TaskRepository {
  public async projectExistsInOrg(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.projects
         WHERE organization_id = $1
           AND id = $2
       ) AS exists`,
      [organizationId, projectId],
    );
    return result.rows[0]?.exists === true;
  }

  public async milestoneExistsInProject(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    milestoneId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.milestones
         WHERE organization_id = $1
           AND project_id = $2
           AND id = $3
       ) AS exists`,
      [organizationId, projectId, milestoneId],
    );
    return result.rows[0]?.exists === true;
  }

  public async userHasActiveOrgMembership(
    client: PoolClient,
    organizationId: string,
    userId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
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
    return result.rows[0]?.exists === true;
  }

  public async findTaskById(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<TaskRow | null> {
    const result = await client.query<TaskRow>(
      `SELECT ${TASK_SELECT_COLUMNS}
       FROM public.tasks
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, taskId],
    );
    return result.rows[0] ?? null;
  }

  public async findTaskInProject(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    taskId: string,
  ): Promise<TaskRow | null> {
    const result = await client.query<TaskRow>(
      `SELECT ${TASK_SELECT_COLUMNS}
       FROM public.tasks
       WHERE organization_id = $1
         AND project_id = $2
         AND id = $3`,
      [organizationId, projectId, taskId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Acquires a transaction-scoped PostgreSQL advisory lock keyed by
   * `(organizationId, projectId)` to serialize hierarchy-mutating operations
   * (subtask creation and reparenting) within a project. Prevents concurrent
   * write-skew cycles (e.g. A->B and B->A in parallel) and max-depth violations
   * without introducing deadlocks or requiring elevated table privileges.
   */
  public async lockProjectTaskHierarchy(
    client: PoolClient,
    organizationId: string,
    projectId: string,
  ): Promise<void> {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `task_hierarchy:${organizationId}:${projectId}`,
    ]);
  }

  /**
   * Walks upward from `startTaskId` through `parent_task_id` within the same
   * organization and project, returning the ordered list of ancestor task IDs
   * starting with `startTaskId` itself. Bounded by `maxHops` to guard against
   * any corrupted cycle in legacy data.
   */
  public async getAncestorChain(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    startTaskId: string,
    maxHops = 20,
  ): Promise<string[]> {
    const result = await client.query<{ id: string }>(
      `WITH RECURSIVE ancestors(id, parent_task_id, depth) AS (
         SELECT t.id, t.parent_task_id, 0
         FROM public.tasks t
         WHERE t.organization_id = $1
           AND t.project_id = $2
           AND t.id = $3
         UNION ALL
         SELECT p.id, p.parent_task_id, a.depth + 1
         FROM public.tasks p
         JOIN ancestors a ON p.id = a.parent_task_id
         WHERE p.organization_id = $1
           AND p.project_id = $2
           AND a.depth < $4
       )
       SELECT id FROM ancestors ORDER BY depth ASC`,
      [organizationId, projectId, startTaskId, maxHops],
    );
    return result.rows.map((r) => r.id);
  }

  /**
   * Returns the maximum descendant depth below `rootTaskId` (0 if the task has
   * no subtasks). Used when reparenting a task to ensure its existing subtree
   * does not exceed MAX_SUBTASK_DEPTH.
   */
  public async getMaxSubtreeDepth(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    rootTaskId: string,
    maxHops = 20,
  ): Promise<number> {
    const result = await client.query<{ max_depth: number | null }>(
      `WITH RECURSIVE descendants(id, depth) AS (
         SELECT t.id, 0
         FROM public.tasks t
         WHERE t.organization_id = $1
           AND t.project_id = $2
           AND t.id = $3
         UNION ALL
         SELECT c.id, d.depth + 1
         FROM public.tasks c
         JOIN descendants d ON c.parent_task_id = d.id
         WHERE c.organization_id = $1
           AND c.project_id = $2
           AND d.depth < $4
       )
       SELECT MAX(depth) AS max_depth FROM descendants`,
      [organizationId, projectId, rootTaskId, maxHops],
    );
    return Number(result.rows[0]?.max_depth ?? 0);
  }

  public async createTask(client: PoolClient, input: CreateTaskInput): Promise<TaskRow> {
    const result = await client.query<TaskRow>(
      `INSERT INTO public.tasks (
         organization_id, project_id, milestone_id, parent_task_id, assignee_id,
         title, description, status, priority, due_date, version, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, now())
       RETURNING ${TASK_SELECT_COLUMNS}`,
      [
        input.organizationId,
        input.projectId,
        input.milestoneId,
        input.parentTaskId,
        input.assigneeId,
        input.title,
        input.description,
        input.status,
        input.priority,
        input.dueDate,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to create task');
    }
    return row;
  }

  public async listTasks(
    client: PoolClient,
    organizationId: string,
    query: ListOrgTasksQuery,
  ): Promise<{ rows: TaskRow[]; total: number }> {
    const conditions: string[] = ['organization_id = $1'];
    const params: unknown[] = [organizationId];

    if (query.projectId !== undefined) {
      params.push(query.projectId);
      conditions.push(`project_id = $${params.length}`);
    }
    if (query.state !== undefined) {
      conditions.push(`status <> 'DONE'`);
      if (query.state === 'overdue') {
        conditions.push('due_date < now()');
      }
    }

    if (query.status !== undefined) {
      params.push(query.status);
      conditions.push(`status = $${params.length}`);
    }
    if (query.priority !== undefined) {
      params.push(query.priority);
      conditions.push(`priority = $${params.length}`);
    }
    if (query.assigneeId !== undefined) {
      params.push(query.assigneeId);
      conditions.push(`assignee_id = $${params.length}`);
    }
    if (query.milestoneId !== undefined) {
      params.push(query.milestoneId);
      conditions.push(`milestone_id = $${params.length}`);
    }
    if (query.parentTaskId !== undefined) {
      params.push(query.parentTaskId);
      conditions.push(`parent_task_id = $${params.length}`);
    }
    if (query.dueBefore !== undefined) {
      params.push(query.dueBefore);
      conditions.push(`due_date <= $${params.length}`);
    }
    if (query.dueAfter !== undefined) {
      params.push(query.dueAfter);
      conditions.push(`due_date >= $${params.length}`);
    }
    if (query.search !== undefined) {
      params.push(`%${escapeLikePattern(query.search)}%`);
      conditions.push(`title ILIKE $${params.length}`);
    }

    const whereClause = conditions.join(' AND ');

    const countResult = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.tasks
       WHERE ${whereClause}`,
      params,
    );
    const total = Number.parseInt(countResult.rows[0]?.count ?? '0', 10);

    const listParams = [...params, query.limit, query.offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const rowsResult = await client.query<TaskRow>(
      `SELECT ${TASK_SELECT_COLUMNS}
       FROM public.tasks
       WHERE ${whereClause}
       ORDER BY ${TASK_SORT_COLUMNS[query.sort]} ${query.order === 'desc' ? 'DESC' : 'ASC'} NULLS LAST,
                created_at DESC, id ASC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      listParams,
    );

    return { rows: rowsResult.rows, total };
  }

  /**
   * Atomic optimistic-concurrency compare-and-swap update.
   * Updates the row ONLY when `version = expectedVersion`, atomically
   * incrementing `version = version + 1`. Returns `null` when the row no longer
   * matches `expectedVersion` (or was concurrently deleted).
   */
  public async updateTaskWithVersion(
    client: PoolClient,
    organizationId: string,
    taskId: string,
    expectedVersion: number,
    patch: UpdateTaskPatch,
  ): Promise<TaskRow | null> {
    const sets: string[] = [];
    const params: unknown[] = [organizationId, taskId, expectedVersion];

    if (patch.title !== undefined) {
      params.push(patch.title);
      sets.push(`title = $${params.length}`);
    }
    if (patch.description !== undefined) {
      params.push(patch.description);
      sets.push(`description = $${params.length}`);
    }
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.priority !== undefined) {
      params.push(patch.priority);
      sets.push(`priority = $${params.length}`);
    }
    if (patch.milestoneId !== undefined) {
      params.push(patch.milestoneId);
      sets.push(`milestone_id = $${params.length}`);
    }
    if (patch.parentTaskId !== undefined) {
      params.push(patch.parentTaskId);
      sets.push(`parent_task_id = $${params.length}`);
    }
    if (patch.assigneeId !== undefined) {
      params.push(patch.assigneeId);
      sets.push(`assignee_id = $${params.length}`);
    }
    if (patch.dueDate !== undefined) {
      params.push(patch.dueDate);
      sets.push(`due_date = $${params.length}`);
    }

    sets.push('version = version + 1');
    sets.push('updated_at = now()');

    const result = await client.query<TaskRow>(
      `UPDATE public.tasks
       SET ${sets.join(', ')}
       WHERE organization_id = $1
         AND id = $2
         AND version = $3
       RETURNING ${TASK_SELECT_COLUMNS}`,
      params,
    );

    return result.rows[0] ?? null;
  }

  public async taskHasSubtasks(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.tasks
         WHERE organization_id = $1
           AND parent_task_id = $2
       ) AS exists`,
      [organizationId, taskId],
    );
    return result.rows[0]?.exists === true;
  }

  public async taskHasActivities(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<boolean> {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM public.task_activities
         WHERE organization_id = $1
           AND task_id = $2
       ) AS exists`,
      [organizationId, taskId],
    );
    return result.rows[0]?.exists === true;
  }

  public async deleteTaskById(
    client: PoolClient,
    organizationId: string,
    taskId: string,
  ): Promise<boolean> {
    const result = await client.query(
      `DELETE FROM public.tasks
       WHERE organization_id = $1
         AND id = $2`,
      [organizationId, taskId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  public async insertTaskActivity(
    client: PoolClient,
    input: InsertTaskActivityInput,
  ): Promise<TaskActivityRow> {
    const result = await client.query<TaskActivityRow>(
      `INSERT INTO public.task_activities (
         organization_id, task_id, actor_id, action,
         old_values, new_values, task_version, request_id
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
       RETURNING id, organization_id, task_id, actor_id, action,
                 old_values, new_values, task_version, request_id, created_at`,
      [
        input.organizationId,
        input.taskId,
        input.actorId,
        input.action,
        input.oldValues ? JSON.stringify(input.oldValues) : null,
        input.newValues ? JSON.stringify(input.newValues) : null,
        input.taskVersion,
        input.requestId,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to write task activity');
    }
    return row;
  }

  public async listTaskActivities(
    client: PoolClient,
    organizationId: string,
    taskId: string,
    query: ListTaskActivitiesQuery,
  ): Promise<{ rows: TaskActivityRow[]; total: number }> {
    const countResult = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM public.task_activities
       WHERE organization_id = $1
         AND task_id = $2`,
      [organizationId, taskId],
    );
    const total = Number.parseInt(countResult.rows[0]?.count ?? '0', 10);

    const rowsResult = await client.query<TaskActivityRow>(
      `SELECT id, organization_id, task_id, actor_id, action,
              old_values, new_values, task_version, request_id, created_at
       FROM public.task_activities
       WHERE organization_id = $1
         AND task_id = $2
       ORDER BY created_at DESC, id DESC
       LIMIT $3 OFFSET $4`,
      [organizationId, taskId, query.limit, query.offset],
    );

    return { rows: rowsResult.rows, total };
  }

  public async insertOutboxEvent(client: PoolClient, input: InsertOutboxEventInput): Promise<void> {
    await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key, status, attempts
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'PENDING', 0)`,
      [
        input.organizationId,
        input.eventType,
        input.aggregateType,
        input.aggregateId,
        JSON.stringify(input.payload),
        input.correlationId,
        input.idempotencyKey,
      ],
    );
  }

  public async writeAuditLog(client: PoolClient, input: WriteTaskAuditLogInput): Promise<void> {
    await client.query(
      `INSERT INTO public.audit_logs (
         organization_id, actor_id, action, resource_type, resource_id,
         metadata, correlation_id, ip_address
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        input.organizationId,
        input.actorId,
        input.action,
        input.resourceType,
        input.resourceId,
        JSON.stringify(input.metadata),
        input.correlationId,
        input.ipAddress,
      ],
    );
  }
}
