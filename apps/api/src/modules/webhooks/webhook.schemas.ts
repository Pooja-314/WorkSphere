import { z } from 'zod';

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

export const webhookEventSchema = z.enum(SUPPORTED_WEBHOOK_EVENTS);

export const webhookDeliveryStatusSchema = z.enum([
  'PENDING',
  'DELIVERED',
  'FAILED',
  'DEAD_LETTER',
]);

export const webhookIdParamsSchema = z.object({
  orgId: z.string().uuid('Invalid organization ID'),
  webhookId: z.string().uuid('Invalid webhook ID'),
});

export const deliveryIdParamsSchema = z.object({
  orgId: z.string().uuid('Invalid organization ID'),
  deliveryId: z.string().uuid('Invalid delivery ID'),
});

export const createWebhookBodySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  url: z.string().trim().url('Valid webhook URL is required').max(2048),
  subscribedEvents: z
    .array(webhookEventSchema)
    .min(1, 'At least one subscribed event is required')
    .max(20)
    .transform((events) => Array.from(new Set(events))),
  isActive: z.boolean().default(true),
});

export const updateWebhookBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    url: z.string().trim().url().max(2048).optional(),
    subscribedEvents: z
      .array(webhookEventSchema)
      .min(1)
      .max(20)
      .transform((events) => Array.from(new Set(events)))
      .optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.url !== undefined ||
      data.subscribedEvents !== undefined ||
      data.isActive !== undefined,
    { message: 'At least one field must be provided to update' },
  );

export const listWebhooksQuerySchema = z.object({
  includeDeleted: z
    .enum(['true', 'false'])
    .optional()
    .transform((val) => val === 'true'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export const listDeliveriesQuerySchema = z.object({
  status: webhookDeliveryStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type CreateWebhookInput = z.infer<typeof createWebhookBodySchema>;
export type UpdateWebhookInput = z.infer<typeof updateWebhookBodySchema>;
export type ListWebhooksQuery = z.infer<typeof listWebhooksQuerySchema>;
export type ListDeliveriesQuery = z.infer<typeof listDeliveriesQuerySchema>;
