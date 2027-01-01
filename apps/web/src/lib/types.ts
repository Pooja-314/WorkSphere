import type { OrganizationRole } from '@worksphere/shared-types';

export type { OrganizationRole };

export interface SafeUser {
  id: string;
  email: string;
  fullName: string;
  isPlatformAdmin: boolean;
  isActive: boolean;
  createdAt: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  role: OrganizationRole;
  planTier?: string;
  joinedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface MemberDto {
  id: string;
  organizationId: string;
  userId: string;
  email: string;
  fullName: string;
  role: OrganizationRole;
  isActive: boolean;
  joinedAt: string;
  updatedAt: string;
}

export interface TeamDto {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateOrganizationInput {
  name: string;
  slug: string;
}

export type ProjectStatus = 'ACTIVE' | 'ON_HOLD' | 'COMPLETED' | 'ARCHIVED';
export type MilestoneStatus = 'OPEN' | 'COMPLETED' | 'ARCHIVED';
export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'IN_REVIEW' | 'DONE' | 'BLOCKED';
export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export interface ProjectDto {
  id: string;
  organizationId: string;
  teamId: string | null;
  name: string;
  description: string | null;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MilestoneDto {
  id: string;
  organizationId: string;
  projectId: string;
  title: string;
  description: string | null;
  dueDate: string | null;
  status: MilestoneStatus;
  createdAt: string;
  updatedAt: string;
}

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

export type WorkflowTriggerType = 'TASK_CREATED' | 'TASK_STATUS_CHANGED' | 'TASK_OVERDUE';
export type WorkflowActionType = 'ASSIGN_USER' | 'SEND_NOTIFICATION' | 'DISPATCH_WEBHOOK';
export type WorkflowExecutionStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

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

export const SUPPORTED_WEBHOOK_EVENTS = [
  'task.created',
  'task.updated',
  'task.status_changed',
  'task.overdue',
  'comment.created',
  'attachment.uploaded',
  'member.invited',
  'member.joined',
] as const;

export type SupportedWebhookEvent = (typeof SUPPORTED_WEBHOOK_EVENTS)[number];
export type WebhookDeliveryStatus = 'PENDING' | 'DELIVERED' | 'FAILED' | 'DEAD_LETTER';

export interface WebhookEndpointDto {
  id: string;
  organizationId: string;
  name: string;
  url: string;
  subscribedEvents: SupportedWebhookEvent[];
  isActive: boolean;
  keyVersion?: number;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDeliveryDto {
  id: string;
  organizationId: string;
  webhookEndpointId: string;
  eventName: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  httpStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

export interface NotificationDto {
  id: string;
  organizationId: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  metadata: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
}

export interface AuditLogDto {
  id: string;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  correlationId: string | null;
  ipAddress: string | null;
  createdAt: string;
}

export interface PaginationMeta {
  total: number;
  limit: number;
  offset: number;
}
