import { z } from 'zod';

export const outboxJobEnvelopeSchema = z
  .object({
    outboxEventId: z.string().uuid(),
    organizationId: z.string().uuid(),
    eventType: z.string().min(1).max(120),
    aggregateType: z.string().min(1).max(80),
    aggregateId: z.string().uuid(),
    payload: z.record(z.string(), z.unknown()),
    correlationId: z.string().min(1).max(200),
    idempotencyKey: z.string().min(1).max(300),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const taskCreatedPayloadSchema = z.object({
  taskId: z.string().uuid(),
  projectId: z.string().uuid(),
  organizationId: z.string().uuid(),
  actorId: z.string().uuid(),
  version: z.number().int().positive(),
  title: z.string().min(1).max(200),
  status: z.string().min(1).max(40),
  priority: z.string().min(1).max(40),
  assigneeId: z.string().uuid().nullable().optional(),
  milestoneId: z.string().uuid().nullable().optional(),
  parentTaskId: z.string().uuid().nullable().optional(),
});

export const taskAssignedPayloadSchema = z.object({
  taskId: z.string().uuid(),
  projectId: z.string().uuid(),
  organizationId: z.string().uuid(),
  actorId: z.string().uuid(),
  previousVersion: z.number().int().positive(),
  version: z.number().int().positive(),
  oldValues: z.record(z.string(), z.unknown()),
  newValues: z.object({
    assigneeId: z.string().uuid().nullable().optional(),
  }),
});

export const taskStatusChangedPayloadSchema = z.object({
  taskId: z.string().uuid(),
  projectId: z.string().uuid(),
  organizationId: z.string().uuid(),
  actorId: z.string().uuid(),
  previousVersion: z.number().int().positive(),
  version: z.number().int().positive(),
  oldValues: z.record(z.string(), z.unknown()),
  newValues: z.object({
    status: z.string().min(1).max(40),
  }),
});

export const commentCreatedPayloadSchema = z.object({
  commentId: z.string().uuid(),
  taskId: z.string().uuid(),
  projectId: z.string().uuid(),
  organizationId: z.string().uuid(),
  authorId: z.string().uuid(),
});

export const attachmentUploadedPayloadSchema = z.object({
  attachmentId: z.string().uuid(),
  taskId: z.string().uuid(),
  projectId: z.string().uuid(),
  organizationId: z.string().uuid(),
  uploadedById: z.string().uuid(),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(150),
  sizeBytes: z.number().int().positive(),
});

export const NON_NOTIFICATION_EVENT_TYPES = new Set<string>([
  'task.updated',
  'task.deleted',
  'comment.updated',
  'comment.deleted',
  'attachment.deleted',
  'member.invited',
  'member.joined',
]);

export type ValidatedOutboxEnvelope = z.infer<typeof outboxJobEnvelopeSchema>;
