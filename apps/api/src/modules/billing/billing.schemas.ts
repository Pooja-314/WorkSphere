import { z } from 'zod';

export const planTierSchema = z.enum(['FREE', 'PRO', 'ENTERPRISE']);
export type PlanTier = z.infer<typeof planTierSchema>;

export const billingWebhookEventTypeSchema = z.enum([
  'subscription.upgraded',
  'subscription.downgraded',
  'subscription.canceled',
]);
export type BillingWebhookEventType = z.infer<typeof billingWebhookEventTypeSchema>;

export const sandboxCheckoutIntentBodySchema = z
  .object({
    targetPlanTier: planTierSchema,
    billingEmail: z.string().trim().email().max(255).optional(),
    returnUrl: z
      .string()
      .trim()
      .url()
      .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
        message: 'returnUrl must use http:// or https://',
      })
      .optional(),
  })
  .strict();

export type SandboxCheckoutIntentBody = z.infer<typeof sandboxCheckoutIntentBodySchema>;

export const sandboxBillingWebhookBodySchema = z
  .object({
    eventId: z.string().trim().min(1).max(200),
    type: billingWebhookEventTypeSchema,
    organizationId: z.string().uuid(),
    planTier: planTierSchema,
    timestamp: z.union([z.string().datetime(), z.number().int().positive()]),
  })
  .strict();

export type SandboxBillingWebhookBody = z.infer<typeof sandboxBillingWebhookBodySchema>;

export interface BillingWebhookEventDto {
  id: string;
  provider: string;
  externalEventId: string;
  status: 'RECEIVED' | 'PROCESSED' | 'FAILED';
  errorMessage: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export interface OrganizationSubscriptionDto {
  organizationId: string;
  planTier: PlanTier;
  updatedAt: string;
  recentWebhookEvents: BillingWebhookEventDto[];
}

export interface SandboxWebhookProcessResult {
  webhookEventId: string | null;
  eventId: string;
  organizationId: string;
  type: BillingWebhookEventType;
  previousPlanTier: PlanTier;
  planTier: PlanTier;
  status: 'RECEIVED' | 'PROCESSED' | 'FAILED';
  duplicate: boolean;
  processed: boolean;
  processedAt: string | null;
}
