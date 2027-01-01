import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { NotFoundError, ServiceUnavailableError, UnauthorizedError } from '../../lib/errors.js';
import type {
  BillingWebhookEventDto,
  OrganizationSubscriptionDto,
  PlanTier,
  SandboxBillingWebhookBody,
  SandboxCheckoutIntentBody,
  SandboxWebhookProcessResult,
} from './billing.schemas.js';

export const BILLING_SIGNATURE_HEADER = 'x-worksphere-billing-signature';
export const BILLING_WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
const BILLING_PROVIDER = 'sandbox';

export interface BillingServiceOptions {
  signingSecret?: string;
  replayWindowSeconds?: number;
  now?: () => number;
}

interface OrganizationRow {
  id: string;
  plan_tier: PlanTier;
  updated_at: Date;
}

interface WebhookEventRow {
  id: string;
  provider: string;
  external_event_id: string;
  status: 'RECEIVED' | 'PROCESSED' | 'FAILED';
  error_message: string | null;
  received_at: Date;
  processed_at: Date | null;
}

interface OwnerRow {
  user_id: string;
}

/**
 * Generates an HMAC-SHA256 `X-WorkSphere-Billing-Signature` header value
 * formatted as `t=<unix_seconds>,v1=<hex_digest>`.
 */
export function signBillingWebhookPayload(
  rawPayload: string,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawPayload}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

/**
 * Verifies `X-WorkSphere-Billing-Signature: t=<unix>,v1=<hex>` using
 * constant-time comparison and a bounded replay window (default 300s).
 */
export function verifyBillingWebhookSignature(
  rawPayload: string,
  signatureHeader: string | undefined,
  secret: string,
  options: { replayWindowSeconds?: number; nowSec?: number } = {},
): { timestampSec: number } {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    throw new UnauthorizedError(
      'Missing X-WorkSphere-Billing-Signature header',
      'MISSING_WEBHOOK_SIGNATURE',
    );
  }

  const parts = signatureHeader
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  let timestampStr: string | undefined;
  let signatureHex: string | undefined;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      throw new UnauthorizedError(
        'Malformed X-WorkSphere-Billing-Signature header',
        'INVALID_WEBHOOK_SIGNATURE',
      );
    }
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't' && timestampStr === undefined) {
      timestampStr = val;
    } else if (key === 'v1' && signatureHex === undefined) {
      signatureHex = val;
    }
  }

  if (
    !timestampStr ||
    !/^\d+$/.test(timestampStr) ||
    !signatureHex ||
    !/^[0-9a-fA-F]{64}$/.test(signatureHex)
  ) {
    throw new UnauthorizedError(
      'Malformed X-WorkSphere-Billing-Signature header',
      'INVALID_WEBHOOK_SIGNATURE',
    );
  }

  const timestampSec = Number.parseInt(timestampStr, 10);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const replayWindow = options.replayWindowSeconds ?? BILLING_WEBHOOK_REPLAY_WINDOW_SECONDS;

  if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > replayWindow) {
    throw new UnauthorizedError(
      'Billing webhook signature timestamp is outside the allowed replay window',
      'WEBHOOK_SIGNATURE_EXPIRED',
    );
  }

  const expectedHex = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawPayload}`, 'utf8')
    .digest('hex');

  const providedBuf = Buffer.from(signatureHex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');

  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new UnauthorizedError('Invalid billing webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
  }

  return { timestampSec };
}

function toWebhookEventDto(row: WebhookEventRow): BillingWebhookEventDto {
  return {
    id: row.id,
    provider: row.provider,
    externalEventId: row.external_event_id,
    status: row.status,
    errorMessage: row.error_message,
    receivedAt: row.received_at.toISOString(),
    processedAt: row.processed_at ? row.processed_at.toISOString() : null,
  };
}

export class BillingService {
  private readonly signingSecret?: string;
  private readonly replayWindowSeconds: number;
  private readonly now: () => number;

  constructor(
    private readonly dbPools: DbPools,
    private readonly env: AppEnv,
    options: BillingServiceOptions = {},
  ) {
    const envWithSecret = env as AppEnv & { WEBHOOK_SIGNING_SECRET?: string };
    this.signingSecret =
      options.signingSecret ??
      envWithSecret.WEBHOOK_SIGNING_SECRET ??
      process.env.WEBHOOK_SIGNING_SECRET;
    this.replayWindowSeconds = options.replayWindowSeconds ?? BILLING_WEBHOOK_REPLAY_WINDOW_SECONDS;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  public getSigningSecret(): string {
    const secret =
      this.signingSecret ??
      (this.env as AppEnv & { WEBHOOK_SIGNING_SECRET?: string }).WEBHOOK_SIGNING_SECRET ??
      process.env.WEBHOOK_SIGNING_SECRET;

    if (!secret || secret.trim().length < 16) {
      throw new ServiceUnavailableError('Billing webhook signing secret is not configured');
    }
    return secret;
  }

  public verifySignature(
    rawPayload: string,
    signatureHeader: string | undefined,
  ): {
    timestampSec: number;
  } {
    const secret = this.getSigningSecret();
    return verifyBillingWebhookSignature(rawPayload, signatureHeader, secret, {
      replayWindowSeconds: this.replayWindowSeconds,
      nowSec: this.now(),
    });
  }

  /**
   * Idempotently processes a verified sandbox billing webhook event inside a
   * tenant-scoped PostgreSQL transaction (`SET LOCAL app.current_org_id`).
   *
   * - Deduplicates via `UNIQUE (provider, external_event_id)` on `public.webhook_events`.
   * - Respects `organizations_update_scoped` FORCE RLS by resolving the organization's
   *   OWNER membership inside the transaction and setting transaction-local `app.current_user_id`.
   * - Records `BILLING_PLAN_UPDATED` in append-only `public.audit_logs`.
   * - Transitions `public.webhook_events` from `RECEIVED` -> `PROCESSED` (or `FAILED`)
   *   obeying `trg_webhook_events_transition` and column-level UPDATE privileges.
   */
  public async processSandboxWebhookEvent(
    payload: SandboxBillingWebhookBody,
    requestId: string,
    ipAddress: string | null,
  ): Promise<SandboxWebhookProcessResult> {
    const effectivePlanTier: PlanTier =
      payload.type === 'subscription.canceled' ? 'FREE' : payload.planTier;

    return this.dbPools.appDb.withTransaction(
      { organizationId: payload.organizationId },
      async (client) => {
        const orgRes = await client.query<OrganizationRow>(
          `SELECT id, plan_tier, updated_at
           FROM public.organizations
           WHERE id = $1`,
          [payload.organizationId],
        );
        const org = orgRes.rows[0];
        if (!org) {
          throw new NotFoundError('Organization not found', 'ORGANIZATION_NOT_FOUND');
        }

        const insertRes = await client.query<{
          id: string;
          status: 'RECEIVED' | 'PROCESSED' | 'FAILED';
          received_at: Date;
          processed_at: Date | null;
        }>(
          `INSERT INTO public.webhook_events (
             organization_id,
             provider,
             external_event_id,
             payload,
             status
           )
           VALUES ($1, $2, $3, $4::jsonb, 'RECEIVED'::public."WebhookStatus")
           ON CONFLICT (provider, external_event_id) DO NOTHING
           RETURNING id, status, received_at, processed_at`,
          [payload.organizationId, BILLING_PROVIDER, payload.eventId, JSON.stringify(payload)],
        );

        // Duplicate delivery: return idempotently without re-applying plan update or audit log.
        if (insertRes.rowCount === 0) {
          const existingRes = await client.query<WebhookEventRow>(
            `SELECT id, provider, external_event_id, status, error_message, received_at, processed_at
             FROM public.webhook_events
             WHERE provider = $1 AND external_event_id = $2
             LIMIT 1`,
            [BILLING_PROVIDER, payload.eventId],
          );
          const existing = existingRes.rows[0];
          return {
            webhookEventId: existing?.id ?? null,
            eventId: payload.eventId,
            organizationId: payload.organizationId,
            type: payload.type,
            previousPlanTier: org.plan_tier,
            planTier: org.plan_tier,
            status: existing?.status ?? 'PROCESSED',
            duplicate: true,
            processed: false,
            processedAt: existing?.processed_at ? existing.processed_at.toISOString() : null,
          };
        }

        const webhookEventId = insertRes.rows[0]!.id;

        // Resolve an organization OWNER to satisfy `organizations_update_scoped` FORCE RLS
        const ownerRes = await client.query<OwnerRow>(
          `SELECT user_id
           FROM public.memberships
           WHERE organization_id = $1 AND role = 'OWNER'::public."OrganizationRole"
           ORDER BY created_at ASC
           LIMIT 1`,
          [payload.organizationId],
        );
        const owner = ownerRes.rows[0];

        if (!owner) {
          await client.query(
            `UPDATE public.webhook_events
             SET status = 'FAILED'::public."WebhookStatus",
                 error_message = $2
             WHERE id = $1`,
            [webhookEventId, 'Organization has no OWNER membership to authorize plan update'],
          );
          return {
            webhookEventId,
            eventId: payload.eventId,
            organizationId: payload.organizationId,
            type: payload.type,
            previousPlanTier: org.plan_tier,
            planTier: org.plan_tier,
            status: 'FAILED',
            duplicate: false,
            processed: false,
            processedAt: null,
          };
        }

        // Bind transaction-local owner context strictly for this verified webhook transaction
        await client.query(`SELECT pg_catalog.set_config('app.current_user_id', $1, true)`, [
          owner.user_id,
        ]);

        const updateOrgRes = await client.query<OrganizationRow>(
          `UPDATE public.organizations
           SET plan_tier = $2::public."PlanTier",
               updated_at = NOW()
           WHERE id = $1
           RETURNING id, plan_tier, updated_at`,
          [payload.organizationId, effectivePlanTier],
        );

        const updatedOrg = updateOrgRes.rows[0];
        if (!updatedOrg) {
          await client.query(
            `UPDATE public.webhook_events
             SET status = 'FAILED'::public."WebhookStatus",
                 error_message = $2
             WHERE id = $1`,
            [webhookEventId, 'Failed to update organization plan tier'],
          );
          return {
            webhookEventId,
            eventId: payload.eventId,
            organizationId: payload.organizationId,
            type: payload.type,
            previousPlanTier: org.plan_tier,
            planTier: org.plan_tier,
            status: 'FAILED',
            duplicate: false,
            processed: false,
            processedAt: null,
          };
        }

        await client.query(
          `INSERT INTO public.audit_logs (
             organization_id,
             actor_id,
             action,
             resource_type,
             resource_id,
             metadata,
             correlation_id,
             ip_address
           )
           VALUES ($1, NULL, 'BILLING_PLAN_UPDATED', 'organization', $2, $3::jsonb, $4, $5)`,
          [
            payload.organizationId,
            payload.organizationId,
            JSON.stringify({
              provider: BILLING_PROVIDER,
              externalEventId: payload.eventId,
              eventType: payload.type,
              previousPlanTier: org.plan_tier,
              newPlanTier: updatedOrg.plan_tier,
            }),
            requestId,
            ipAddress,
          ],
        );

        const processedRes = await client.query<{ processed_at: Date }>(
          `UPDATE public.webhook_events
           SET status = 'PROCESSED'::public."WebhookStatus",
               processed_at = NOW(),
               error_message = NULL
           WHERE id = $1
           RETURNING processed_at`,
          [webhookEventId],
        );

        const processedAt = processedRes.rows[0]?.processed_at ?? new Date();

        return {
          webhookEventId,
          eventId: payload.eventId,
          organizationId: payload.organizationId,
          type: payload.type,
          previousPlanTier: org.plan_tier,
          planTier: updatedOrg.plan_tier,
          status: 'PROCESSED',
          duplicate: false,
          processed: true,
          processedAt: processedAt.toISOString(),
        };
      },
    );
  }

  public async getOrganizationSubscription(tenant: {
    organizationId: string;
    userId: string;
  }): Promise<OrganizationSubscriptionDto> {
    return this.dbPools.appDb.withTenantTx(
      { organizationId: tenant.organizationId, userId: tenant.userId },
      async (client) => {
        const orgRes = await client.query<OrganizationRow>(
          `SELECT id, plan_tier, updated_at
           FROM public.organizations
           WHERE id = $1`,
          [tenant.organizationId],
        );
        const org = orgRes.rows[0];
        if (!org) {
          throw new NotFoundError('Organization not found', 'ORGANIZATION_NOT_FOUND');
        }

        const eventsRes = await client.query<WebhookEventRow>(
          `SELECT id, provider, external_event_id, status, error_message, received_at, processed_at
           FROM public.webhook_events
           WHERE organization_id = $1
           ORDER BY received_at DESC
           LIMIT 20`,
          [tenant.organizationId],
        );

        return {
          organizationId: org.id,
          planTier: org.plan_tier,
          updatedAt: org.updated_at.toISOString(),
          recentWebhookEvents: eventsRes.rows.map(toWebhookEventDto),
        };
      },
    );
  }

  public async createSandboxCheckoutIntent(
    tenant: { organizationId: string; userId: string },
    body: SandboxCheckoutIntentBody,
  ): Promise<{
    intentId: string;
    provider: 'sandbox';
    organizationId: string;
    currentPlanTier: PlanTier;
    targetPlanTier: PlanTier;
    status: 'PENDING_WEBHOOK_CONFIRMATION';
    webhookEndpoint: string;
    createdAt: string;
  }> {
    const current = await this.getOrganizationSubscription(tenant);
    return {
      intentId: `sbx_intent_${randomUUID()}`,
      provider: BILLING_PROVIDER,
      organizationId: tenant.organizationId,
      currentPlanTier: current.planTier,
      targetPlanTier: body.targetPlanTier,
      status: 'PENDING_WEBHOOK_CONFIRMATION',
      webhookEndpoint: '/api/v1/webhooks/billing/sandbox',
      createdAt: new Date().toISOString(),
    };
  }
}
