import type { DbPools } from '../../db/dbPools.js';
import type { TenantContext } from '../../types/express.js';
import { ConflictError, NotFoundError, ValidationError } from '../../lib/errors.js';
import { assertOrgPermission } from '../../lib/rbac.js';
import {
  MAX_SUBTASK_DEPTH,
  type CreateTaskBody,
  type ListOrgTasksQuery,
  type ListTaskActivitiesQuery,
  type ListTasksQuery,
  type TaskActivityDto,
  type TaskDto,
  type UpdateTaskBody,
} from './task.schemas.js';
import {
  TaskRepository,
  toTaskActivityDto,
  toTaskDto,
  type TaskRow,
  type UpdateTaskPatch,
} from './task.repository.js';

export interface TaskRequestMeta {
  requestId: string;
  ipAddress: string | null;
}

function isPgError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function computeTaskDiff(
  before: TaskRow,
  after: TaskRow,
): {
  oldValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  statusChanged: boolean;
  assigneeChanged: boolean;
} {
  const oldValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};

  if (before.title !== after.title) {
    oldValues.title = before.title;
    newValues.title = after.title;
  }
  if (before.description !== after.description) {
    oldValues.description = before.description;
    newValues.description = after.description;
  }
  const statusChanged = before.status !== after.status;
  if (statusChanged) {
    oldValues.status = before.status;
    newValues.status = after.status;
  }
  if (before.priority !== after.priority) {
    oldValues.priority = before.priority;
    newValues.priority = after.priority;
  }
  if (before.milestone_id !== after.milestone_id) {
    oldValues.milestoneId = before.milestone_id;
    newValues.milestoneId = after.milestone_id;
  }
  if (before.parent_task_id !== after.parent_task_id) {
    oldValues.parentTaskId = before.parent_task_id;
    newValues.parentTaskId = after.parent_task_id;
  }
  const assigneeChanged = before.assignee_id !== after.assignee_id;
  if (assigneeChanged) {
    oldValues.assigneeId = before.assignee_id;
    newValues.assigneeId = after.assignee_id;
  }
  const beforeDue = before.due_date ? before.due_date.toISOString() : null;
  const afterDue = after.due_date ? after.due_date.toISOString() : null;
  if (beforeDue !== afterDue) {
    oldValues.dueDate = beforeDue;
    newValues.dueDate = afterDue;
  }

  return { oldValues, newValues, statusChanged, assigneeChanged };
}

export class TaskService {
  private readonly repo: TaskRepository;

  constructor(
    private readonly dbPools: DbPools,
    repo?: TaskRepository,
  ) {
    this.repo = repo ?? new TaskRepository();
  }

  public async createTask(
    tenant: TenantContext,
    projectId: string,
    input: CreateTaskBody,
    meta: TaskRequestMeta,
  ): Promise<TaskDto> {
    assertOrgPermission(tenant.role, 'task:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const projectExists = await this.repo.projectExistsInOrg(
          client,
          tenant.organizationId,
          projectId,
        );
        if (!projectExists) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        const milestoneId = input.milestoneId ?? null;
        if (milestoneId !== null) {
          const milestoneValid = await this.repo.milestoneExistsInProject(
            client,
            tenant.organizationId,
            projectId,
            milestoneId,
          );
          if (!milestoneValid) {
            throw new ValidationError('Milestone does not belong to this project', [
              { field: 'milestoneId', code: 'MILESTONE_NOT_IN_PROJECT' },
            ]);
          }
        }

        const parentTaskId = input.parentTaskId ?? null;
        if (parentTaskId !== null) {
          await this.repo.lockProjectTaskHierarchy(client, tenant.organizationId, projectId);

          const parentTask = await this.repo.findTaskInProject(
            client,
            tenant.organizationId,
            projectId,
            parentTaskId,
          );
          if (!parentTask) {
            throw new ValidationError('Parent task does not belong to this project', [
              { field: 'parentTaskId', code: 'PARENT_TASK_NOT_IN_PROJECT' },
            ]);
          }

          const ancestors = await this.repo.getAncestorChain(
            client,
            tenant.organizationId,
            projectId,
            parentTaskId,
          );
          if (ancestors.length > MAX_SUBTASK_DEPTH) {
            throw new ValidationError(
              `Subtask hierarchy cannot exceed maximum depth of ${MAX_SUBTASK_DEPTH}`,
              [{ field: 'parentTaskId', code: 'SUBTASK_MAX_DEPTH_EXCEEDED' }],
            );
          }
        }

        const assigneeId = input.assigneeId ?? null;
        if (assigneeId !== null) {
          const memberValid = await this.repo.userHasActiveOrgMembership(
            client,
            tenant.organizationId,
            assigneeId,
          );
          if (!memberValid) {
            throw new ValidationError('Assignee must be an active member of this organization', [
              { field: 'assigneeId', code: 'INVALID_ASSIGNEE' },
            ]);
          }
        }

        let created: TaskRow;
        try {
          created = await this.repo.createTask(client, {
            organizationId: tenant.organizationId,
            projectId,
            milestoneId,
            parentTaskId,
            assigneeId,
            title: input.title,
            description: input.description ?? null,
            status: input.status,
            priority: input.priority,
            dueDate: input.dueDate ?? null,
          });
        } catch (error) {
          if (isPgError(error, '23503')) {
            throw new ConflictError(
              'Referenced milestone, parent task, or assignee is no longer valid',
              'TASK_REFERENCE_CONFLICT',
            );
          }
          throw error;
        }

        const dto = toTaskDto(created);

        await this.repo.insertTaskActivity(client, {
          organizationId: tenant.organizationId,
          taskId: created.id,
          actorId: tenant.userId,
          action: 'TASK_CREATED',
          oldValues: null,
          newValues: {
            title: dto.title,
            status: dto.status,
            priority: dto.priority,
            milestoneId: dto.milestoneId,
            parentTaskId: dto.parentTaskId,
            assigneeId: dto.assigneeId,
            dueDate: dto.dueDate,
          },
          taskVersion: created.version,
          requestId: meta.requestId,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'task.created',
          aggregateType: 'task',
          aggregateId: created.id,
          payload: {
            taskId: created.id,
            projectId: created.project_id,
            organizationId: created.organization_id,
            actorId: tenant.userId,
            version: created.version,
            title: created.title,
            status: created.status,
            priority: created.priority,
            assigneeId: created.assignee_id,
            milestoneId: created.milestone_id,
            parentTaskId: created.parent_task_id,
          },
          correlationId: meta.requestId,
          idempotencyKey: `task.created:${created.id}:v${created.version}`,
        });

        return dto;
      },
    );
  }

  public async listProjectTasks(
    tenant: TenantContext,
    projectId: string,
    query: ListTasksQuery,
  ): Promise<{
    tasks: TaskDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const projectExists = await this.repo.projectExistsInOrg(
          client,
          tenant.organizationId,
          projectId,
        );
        if (!projectExists) {
          throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
        }

        const { rows, total } = await this.repo.listTasks(client, tenant.organizationId, {
          ...query,
          projectId,
        });

        return {
          tasks: rows.map(toTaskDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async listOrgTasks(
    tenant: TenantContext,
    query: ListOrgTasksQuery,
  ): Promise<{
    tasks: TaskDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const { rows, total } = await this.repo.listTasks(client, tenant.organizationId, query);
        return {
          tasks: rows.map(toTaskDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }

  public async getTask(tenant: TenantContext, taskId: string): Promise<TaskDto> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const row = await this.repo.findTaskById(client, tenant.organizationId, taskId);
        if (!row) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }
        return toTaskDto(row);
      },
    );
  }

  public async updateTask(
    tenant: TenantContext,
    taskId: string,
    input: UpdateTaskBody,
    meta: TaskRequestMeta,
  ): Promise<TaskDto> {
    assertOrgPermission(tenant.role, 'task:write');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findTaskById(client, tenant.organizationId, taskId);
        if (!existing) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        // Fast-path stale version check before relational validations
        if (existing.version !== input.version) {
          throw new ConflictError('Task was modified by another request', 'VERSION_CONFLICT', [
            { expectedVersion: input.version, currentVersion: existing.version },
          ]);
        }

        if (input.milestoneId !== undefined && input.milestoneId !== null) {
          const milestoneValid = await this.repo.milestoneExistsInProject(
            client,
            tenant.organizationId,
            existing.project_id,
            input.milestoneId,
          );
          if (!milestoneValid) {
            throw new ValidationError('Milestone does not belong to this project', [
              { field: 'milestoneId', code: 'MILESTONE_NOT_IN_PROJECT' },
            ]);
          }
        }

        if (input.parentTaskId !== undefined && input.parentTaskId !== null) {
          if (input.parentTaskId === taskId) {
            throw new ValidationError('A task cannot be its own parent', [
              { field: 'parentTaskId', code: 'TASK_SELF_PARENT_FORBIDDEN' },
            ]);
          }

          await this.repo.lockProjectTaskHierarchy(
            client,
            tenant.organizationId,
            existing.project_id,
          );

          const parentTask = await this.repo.findTaskInProject(
            client,
            tenant.organizationId,
            existing.project_id,
            input.parentTaskId,
          );
          if (!parentTask) {
            throw new ValidationError('Parent task does not belong to this project', [
              { field: 'parentTaskId', code: 'PARENT_TASK_NOT_IN_PROJECT' },
            ]);
          }

          const ancestors = await this.repo.getAncestorChain(
            client,
            tenant.organizationId,
            existing.project_id,
            input.parentTaskId,
          );
          if (ancestors.includes(taskId)) {
            throw new ValidationError('Circular task hierarchy is not allowed', [
              { field: 'parentTaskId', code: 'TASK_CIRCULAR_HIERARCHY' },
            ]);
          }

          const subtreeHeight = await this.repo.getMaxSubtreeDepth(
            client,
            tenant.organizationId,
            existing.project_id,
            taskId,
          );
          if (ancestors.length + subtreeHeight > MAX_SUBTASK_DEPTH) {
            throw new ValidationError(
              `Subtask hierarchy cannot exceed maximum depth of ${MAX_SUBTASK_DEPTH}`,
              [{ field: 'parentTaskId', code: 'SUBTASK_MAX_DEPTH_EXCEEDED' }],
            );
          }
        }

        if (input.assigneeId !== undefined && input.assigneeId !== null) {
          const memberValid = await this.repo.userHasActiveOrgMembership(
            client,
            tenant.organizationId,
            input.assigneeId,
          );
          if (!memberValid) {
            throw new ValidationError('Assignee must be an active member of this organization', [
              { field: 'assigneeId', code: 'INVALID_ASSIGNEE' },
            ]);
          }
        }

        const patch: UpdateTaskPatch = {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.milestoneId !== undefined ? { milestoneId: input.milestoneId } : {}),
          ...(input.parentTaskId !== undefined ? { parentTaskId: input.parentTaskId } : {}),
          ...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
          ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
        };

        // Atomic compare-and-swap on version (protects concurrent PATCH races)
        let updated: TaskRow | null;
        try {
          updated = await this.repo.updateTaskWithVersion(
            client,
            tenant.organizationId,
            taskId,
            input.version,
            patch,
          );
        } catch (error) {
          if (isPgError(error, '23503')) {
            throw new ConflictError(
              'Referenced milestone, parent task, or assignee is no longer valid',
              'TASK_REFERENCE_CONFLICT',
            );
          }
          throw error;
        }

        if (!updated) {
          const current = await this.repo.findTaskById(client, tenant.organizationId, taskId);
          if (!current) {
            throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
          }
          throw new ConflictError('Task was modified by another request', 'VERSION_CONFLICT', [
            { expectedVersion: input.version, currentVersion: current.version },
          ]);
        }

        const { oldValues, newValues, statusChanged, assigneeChanged } = computeTaskDiff(
          existing,
          updated,
        );

        const activityAction = statusChanged
          ? 'TASK_STATUS_CHANGED'
          : assigneeChanged
            ? 'TASK_ASSIGNED'
            : 'TASK_UPDATED';

        const outboxEventType = statusChanged
          ? 'task.status_changed'
          : assigneeChanged
            ? 'task.assigned'
            : 'task.updated';

        await this.repo.insertTaskActivity(client, {
          organizationId: tenant.organizationId,
          taskId: updated.id,
          actorId: tenant.userId,
          action: activityAction,
          oldValues,
          newValues,
          taskVersion: updated.version,
          requestId: meta.requestId,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: outboxEventType,
          aggregateType: 'task',
          aggregateId: updated.id,
          payload: {
            taskId: updated.id,
            projectId: updated.project_id,
            organizationId: updated.organization_id,
            actorId: tenant.userId,
            previousVersion: existing.version,
            version: updated.version,
            oldValues,
            newValues,
          },
          correlationId: meta.requestId,
          idempotencyKey: `${outboxEventType}:${updated.id}:v${updated.version}`,
        });

        return toTaskDto(updated);
      },
    );
  }

  public async deleteTask(
    tenant: TenantContext,
    taskId: string,
    meta: TaskRequestMeta,
  ): Promise<void> {
    assertOrgPermission(tenant.role, 'task:write');

    await this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findTaskById(client, tenant.organizationId, taskId);
        if (!existing) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        const hasSubtasks = await this.repo.taskHasSubtasks(client, tenant.organizationId, taskId);
        if (hasSubtasks) {
          throw new ConflictError(
            'Cannot delete a task while subtasks exist; remove or reparent subtasks first',
            'TASK_HAS_SUBTASKS',
          );
        }

        const hasActivities = await this.repo.taskHasActivities(
          client,
          tenant.organizationId,
          taskId,
        );
        if (hasActivities) {
          throw new ConflictError(
            'Cannot permanently delete a task with immutable activity history; mark it DONE or BLOCKED instead',
            'TASK_HAS_ACTIVITY_HISTORY',
          );
        }

        try {
          const deleted = await this.repo.deleteTaskById(client, tenant.organizationId, taskId);
          if (!deleted) {
            throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
          }
        } catch (error) {
          if (isPgError(error, '23503')) {
            throw new ConflictError(
              'Cannot delete task because dependent records reference it',
              'TASK_HAS_DEPENDENCIES',
            );
          }
          throw error;
        }

        await this.repo.writeAuditLog(client, {
          organizationId: tenant.organizationId,
          actorId: tenant.userId,
          action: 'TASK_DELETED',
          resourceType: 'task',
          resourceId: existing.id,
          metadata: {
            projectId: existing.project_id,
            title: existing.title,
            version: existing.version,
          },
          correlationId: meta.requestId,
          ipAddress: meta.ipAddress,
        });

        await this.repo.insertOutboxEvent(client, {
          organizationId: tenant.organizationId,
          eventType: 'task.deleted',
          aggregateType: 'task',
          aggregateId: existing.id,
          payload: {
            taskId: existing.id,
            projectId: existing.project_id,
            organizationId: existing.organization_id,
            actorId: tenant.userId,
            version: existing.version,
          },
          correlationId: meta.requestId,
          idempotencyKey: `task.deleted:${existing.id}:v${existing.version}`,
        });
      },
    );
  }

  public async listTaskActivities(
    tenant: TenantContext,
    taskId: string,
    query: ListTaskActivitiesQuery,
  ): Promise<{
    activities: TaskActivityDto[];
    pagination: { total: number; limit: number; offset: number };
  }> {
    assertOrgPermission(tenant.role, 'task:read');

    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const existing = await this.repo.findTaskById(client, tenant.organizationId, taskId);
        if (!existing) {
          throw new NotFoundError('Task not found', 'TASK_NOT_FOUND');
        }

        const { rows, total } = await this.repo.listTaskActivities(
          client,
          tenant.organizationId,
          taskId,
          query,
        );

        return {
          activities: rows.map(toTaskActivityDto),
          pagination: { total, limit: query.limit, offset: query.offset },
        };
      },
    );
  }
}
