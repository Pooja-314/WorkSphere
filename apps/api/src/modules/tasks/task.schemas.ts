import { z } from 'zod';

export const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'BLOCKED'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_SORT_FIELDS = [
  'dueDate',
  'priority',
  'status',
  'title',
  'createdAt',
  'updatedAt',
] as const;

/**
 * Maximum nesting depth for subtasks beneath a root task (depth 0 = root task,
 * depth 1 = direct child, ..., depth 5 = deepest permitted subtask).
 */
export const MAX_SUBTASK_DEPTH = 5;

const isoDateTimeSchema = z.string().datetime({ offset: true });

export const projectTasksParamsSchema = z.object({
  projectId: z.string().uuid('Invalid projectId'),
});

export const taskIdParamsSchema = z.object({
  taskId: z.string().uuid('Invalid taskId'),
});

export const createTaskBodySchema = z
  .object({
    title: z.string().trim().min(1, 'Task title is required').max(200, 'Task title is too long'),
    description: z.string().trim().max(5000, 'Description is too long').nullable().optional(),
    status: z.enum(TASK_STATUSES).default('TODO'),
    priority: z.enum(TASK_PRIORITIES).default('MEDIUM'),
    milestoneId: z.string().uuid('Invalid milestoneId').nullable().optional(),
    parentTaskId: z.string().uuid('Invalid parentTaskId').nullable().optional(),
    assigneeId: z.string().uuid('Invalid assigneeId').nullable().optional(),
    dueDate: isoDateTimeSchema.nullable().optional(),
  })
  .strict();

export const updateTaskBodySchema = z
  .object({
    version: z
      .number()
      .int('version must be an integer')
      .positive('version must be a positive integer'),
    title: z
      .string()
      .trim()
      .min(1, 'Task title is required')
      .max(200, 'Task title is too long')
      .optional(),
    description: z.string().trim().max(5000, 'Description is too long').nullable().optional(),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    milestoneId: z.string().uuid('Invalid milestoneId').nullable().optional(),
    parentTaskId: z.string().uuid('Invalid parentTaskId').nullable().optional(),
    assigneeId: z.string().uuid('Invalid assigneeId').nullable().optional(),
    dueDate: isoDateTimeSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.title !== undefined ||
      data.description !== undefined ||
      data.status !== undefined ||
      data.priority !== undefined ||
      data.milestoneId !== undefined ||
      data.parentTaskId !== undefined ||
      data.assigneeId !== undefined ||
      data.dueDate !== undefined,
    {
      message: 'At least one mutable task field must be provided alongside version',
    },
  );

export const listTasksQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    assigneeId: z.string().uuid('Invalid assigneeId').optional(),
    milestoneId: z.string().uuid('Invalid milestoneId').optional(),
    parentTaskId: z.string().uuid('Invalid parentTaskId').optional(),
    dueBefore: isoDateTimeSchema.optional(),
    dueAfter: isoDateTimeSchema.optional(),
    search: z.string().trim().min(1).max(100).optional(),
    /** `open` excludes DONE; `overdue` is open and past its due date. */
    state: z.enum(['open', 'overdue']).optional(),
    sort: z.enum(TASK_SORT_FIELDS).default('dueDate'),
    order: z.enum(['asc', 'desc']).default('asc'),
  })
  .strict();

/** Same filters across every project in the organization. */
export const listOrgTasksQuerySchema = listTasksQuerySchema.extend({
  projectId: z.string().uuid('Invalid projectId').optional(),
});

export const listTaskActivitiesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export type CreateTaskBody = z.infer<typeof createTaskBodySchema>;
export type UpdateTaskBody = z.infer<typeof updateTaskBodySchema>;
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;
export type ListOrgTasksQuery = z.infer<typeof listOrgTasksQuerySchema>;
export type ListTaskActivitiesQuery = z.infer<typeof listTaskActivitiesQuerySchema>;

export interface TaskDto {
  id: string;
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
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskActivityDto {
  id: string;
  organizationId: string;
  taskId: string;
  actorId: string;
  action: string;
  oldValues: Record<string, unknown> | null;
  newValues: Record<string, unknown> | null;
  taskVersion: number;
  requestId: string;
  createdAt: string;
}
