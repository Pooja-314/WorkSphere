import { z } from 'zod';
import { TASK_STATUSES } from '../tasks/task.schemas.js';

export const WORKFLOW_TRIGGER_TYPES = [
  'TASK_CREATED',
  'TASK_STATUS_CHANGED',
  'TASK_OVERDUE',
] as const;
export type WorkflowTriggerType = (typeof WORKFLOW_TRIGGER_TYPES)[number];

export const WORKFLOW_ACTION_TYPES = [
  'ASSIGN_USER',
  'SEND_NOTIFICATION',
  'DISPATCH_WEBHOOK',
] as const;
export type WorkflowActionType = (typeof WORKFLOW_ACTION_TYPES)[number];

export const WORKFLOW_EXECUTION_STATUSES = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED'] as const;
export type WorkflowExecutionStatus = (typeof WORKFLOW_EXECUTION_STATUSES)[number];

export const CONDITION_FIELDS = [
  'status',
  'priority',
  'projectId',
  'assigneeId',
  'newStatus',
  'previousStatus',
] as const;

export const CONDITION_OPERATORS = ['eq', 'neq', 'in', 'is_null', 'is_not_null'] as const;

export const workflowConditionItemSchema = z
  .object({
    field: z.enum(CONDITION_FIELDS),
    operator: z.enum(CONDITION_OPERATORS),
    value: z.union([z.string().max(200), z.array(z.string().max(200)).min(1).max(20)]).optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.operator === 'is_null' || item.operator === 'is_not_null') {
      if (item.value !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${item.operator} must not specify a value`,
        });
      }
      return;
    }
    if (item.operator === 'in') {
      if (!Array.isArray(item.value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'in operator requires a non-empty array of strings',
        });
      }
      return;
    }
    if (typeof item.value !== 'string') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${item.operator} operator requires a string value`,
      });
    }
  });

export const workflowConditionsSchema = z
  .object({
    match: z.enum(['ALL', 'ANY']).default('ALL'),
    rules: z.array(workflowConditionItemSchema).max(10).default([]),
  })
  .strict();

export const assignUserActionConfigSchema = z
  .object({
    assigneeId: z.string().uuid('Invalid assigneeId'),
    updateStatus: z.enum(TASK_STATUSES).optional(),
  })
  .strict();

export const sendNotificationActionConfigSchema = z
  .object({
    recipientUserId: z.string().uuid('Invalid recipientUserId').optional(),
    notifyAssignee: z.boolean().default(false),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(2000),
    sendEmail: z.boolean().default(false),
  })
  .strict()
  .refine((cfg) => Boolean(cfg.recipientUserId) || cfg.notifyAssignee, {
    message: 'Either recipientUserId or notifyAssignee=true must be specified',
  });

function isSafeWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    // Block cloud metadata endpoints
    if (host === '169.254.169.254' || host === 'metadata.google.internal') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const dispatchWebhookActionConfigSchema = z
  .object({
    targetUrl: z
      .string()
      .url('Invalid targetUrl')
      .max(500)
      .refine(isSafeWebhookUrl, 'targetUrl must be a permitted http/https URL'),
    eventName: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/, 'Invalid eventName'),
  })
  .strict();

export function validateActionConfigForType(
  actionType: WorkflowActionType,
  rawConfig: unknown,
): Record<string, unknown> | null {
  switch (actionType) {
    case 'ASSIGN_USER': {
      const res = assignUserActionConfigSchema.safeParse(rawConfig);
      return res.success ? res.data : null;
    }
    case 'SEND_NOTIFICATION': {
      const res = sendNotificationActionConfigSchema.safeParse(rawConfig);
      return res.success ? res.data : null;
    }
    case 'DISPATCH_WEBHOOK': {
      const res = dispatchWebhookActionConfigSchema.safeParse(rawConfig);
      return res.success ? res.data : null;
    }
  }
}

export const workflowIdParamsSchema = z.object({
  workflowId: z.string().uuid('Invalid workflowId'),
});

export const createWorkflowBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Workflow name is required').max(150),
    triggerType: z.enum(WORKFLOW_TRIGGER_TYPES),
    conditions: workflowConditionsSchema.default({ match: 'ALL', rules: [] }),
    actionType: z.enum(WORKFLOW_ACTION_TYPES),
    actionConfig: z.record(z.string(), z.unknown()),
    isActive: z.boolean().default(true),
  })
  .strict()
  .superRefine((data, ctx) => {
    const validated = validateActionConfigForType(data.actionType, data.actionConfig);
    if (!validated) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['actionConfig'],
        message: `actionConfig does not match schema for actionType ${data.actionType}`,
      });
    }
  });

export const updateWorkflowBodySchema = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    conditions: workflowConditionsSchema.optional(),
    actionConfig: z.record(z.string(), z.unknown()).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.name !== undefined ||
      d.conditions !== undefined ||
      d.actionConfig !== undefined ||
      d.isActive !== undefined,
    { message: 'At least one field must be provided' },
  );

export const listWorkflowsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
    triggerType: z.enum(WORKFLOW_TRIGGER_TYPES).optional(),
    isActive: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
  })
  .strict();

export const listWorkflowExecutionsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
    status: z.enum(WORKFLOW_EXECUTION_STATUSES).optional(),
  })
  .strict();

export type CreateWorkflowBody = z.infer<typeof createWorkflowBodySchema>;
export type UpdateWorkflowBody = z.infer<typeof updateWorkflowBodySchema>;
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;
export type ListWorkflowExecutionsQuery = z.infer<typeof listWorkflowExecutionsQuerySchema>;

export interface WorkflowRuleDto {
  id: string;
  organizationId: string;
  name: string;
  triggerType: WorkflowTriggerType;
  conditions: Record<string, unknown>;
  actionType: WorkflowActionType;
  actionConfig: Record<string, unknown>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowExecutionDto {
  id: string;
  organizationId: string;
  workflowRuleId: string;
  triggerEventId: string;
  status: WorkflowExecutionStatus;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}
