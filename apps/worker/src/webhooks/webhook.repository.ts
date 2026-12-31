import { WEBHOOK_MANAGER_ROLES } from '@worksphere/shared-types';
import type { PoolClient } from 'pg';

/**
 * SQL condition: the person who set this row's address may still manage webhooks. Without it a
 * removed member's own address would keep receiving the organization's data. NULL never matches.
 */
export const authorizerIsManagerSql = (alias: string): string => `EXISTS (
  SELECT 1
  FROM public.memberships m
  JOIN public.users u ON u.id = m.user_id
  WHERE m.organization_id = ${alias}.organization_id
    AND m.user_id = ${alias}.authorized_by_id
    AND m.role IN (${WEBHOOK_MANAGER_ROLES.map((role) => `'${role}'`).join(', ')})
    AND u.is_active = true
)`;

export interface ActiveWebhookEndpointRow {
  id: string;
  organization_id: string;
  name: string;
  url: string;
  subscribed_events: string[];
  secret_ciphertext: string;
  secret_key_version: number;
  is_active: boolean;
  deleted_at: Date | null;
}

export interface WebhookDeliveryWithEndpointRow {
  delivery_id: string;
  organization_id: string;
  webhook_endpoint_id: string;
  event_id: string;
  event_type: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'DELIVERED' | 'FAILED' | 'DEAD_LETTER';
  attempts: number;
  replay_count: number;
  endpoint_url: string;
  endpoint_secret_ciphertext: string;
  endpoint_secret_key_version: number;
  endpoint_is_active: boolean;
  endpoint_deleted_at: Date | null;
  endpoint_is_authorized: boolean;
}

export class WorkerWebhookRepository {
  async findMatchingActiveEndpoints(
    client: PoolClient,
    organizationId: string,
    eventType: string,
  ): Promise<ActiveWebhookEndpointRow[]> {
    const res = await client.query<ActiveWebhookEndpointRow>(
      `SELECT
         id, organization_id, name, url, subscribed_events,
         secret_ciphertext, secret_key_version, is_active, deleted_at
       FROM public.webhook_endpoints e
       WHERE organization_id = $1
         AND is_active = true
         AND deleted_at IS NULL
         AND $2 = ANY(subscribed_events)
         AND ${authorizerIsManagerSql('e')}
       ORDER BY created_at ASC`,
      [organizationId, eventType],
    );
    return res.rows;
  }

  /**
   * Idempotently inserts a delivery record for `(organization_id, webhook_endpoint_id, event_id)`.
   * Returns the newly inserted delivery ID, or the existing delivery ID if it is still `PENDING`
   * (supporting crash recovery), or `null` if it was already processed/delivered.
   */
  async ensureDeliveryRecord(
    client: PoolClient,
    params: {
      organizationId: string;
      webhookEndpointId: string;
      eventId: string;
      eventType: string;
      idempotencyKey: string;
      payload: Record<string, unknown>;
    },
  ): Promise<{ deliveryId: string; created: boolean } | null> {
    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO public.webhook_deliveries (
         organization_id, webhook_endpoint_id, event_id, event_type,
         idempotency_key, payload, status, attempts, replay_count, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING', 0, 0, now())
       ON CONFLICT (organization_id, webhook_endpoint_id, event_id) DO NOTHING
       RETURNING id`,
      [
        params.organizationId,
        params.webhookEndpointId,
        params.eventId,
        params.eventType,
        params.idempotencyKey,
        JSON.stringify(params.payload),
      ],
    );

    if (insertRes.rowCount === 1) {
      return { deliveryId: insertRes.rows[0]!.id, created: true };
    }

    const existingRes = await client.query<{
      id: string;
      status: 'PENDING' | 'DELIVERED' | 'FAILED' | 'DEAD_LETTER';
    }>(
      `SELECT id, status
       FROM public.webhook_deliveries
       WHERE organization_id = $1
         AND webhook_endpoint_id = $2
         AND event_id = $3`,
      [params.organizationId, params.webhookEndpointId, params.eventId],
    );

    const existing = existingRes.rows[0];
    if (existing && existing.status === 'PENDING') {
      return { deliveryId: existing.id, created: false };
    }

    return null;
  }

  async findDeliveryWithEndpoint(
    client: PoolClient,
    organizationId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryWithEndpointRow | null> {
    const res = await client.query<WebhookDeliveryWithEndpointRow>(
      `SELECT
         d.id AS delivery_id,
         d.organization_id,
         d.webhook_endpoint_id,
         d.event_id,
         d.event_type,
         d.idempotency_key,
         d.payload,
         d.status,
         d.attempts,
         d.replay_count,
         e.url AS endpoint_url,
         e.secret_ciphertext AS endpoint_secret_ciphertext,
         e.secret_key_version AS endpoint_secret_key_version,
         e.is_active AS endpoint_is_active,
         e.deleted_at AS endpoint_deleted_at,
         ${authorizerIsManagerSql('e')} AS endpoint_is_authorized
       FROM public.webhook_deliveries d
       JOIN public.webhook_endpoints e
         ON e.organization_id = d.organization_id
        AND e.id = d.webhook_endpoint_id
       WHERE d.organization_id = $1 AND d.id = $2`,
      [organizationId, deliveryId],
    );
    return res.rows[0] ?? null;
  }

  async markDelivered(
    client: PoolClient,
    organizationId: string,
    deliveryId: string,
    httpStatus: number,
  ): Promise<void> {
    await client.query(
      `UPDATE public.webhook_deliveries
       SET status = 'DELIVERED',
           attempts = attempts + 1,
           http_status = $3,
           last_error = NULL,
           delivered_at = now(),
           updated_at = now()
       WHERE organization_id = $1
         AND id = $2
         AND status <> 'DELIVERED'`,
      [organizationId, deliveryId, httpStatus],
    );
  }

  async markFailedOrDeadLetter(
    client: PoolClient,
    params: {
      organizationId: string;
      deliveryId: string;
      status: 'FAILED' | 'DEAD_LETTER';
      httpStatus: number | null;
      lastError: string;
    },
  ): Promise<void> {
    await client.query(
      `UPDATE public.webhook_deliveries
       SET status = $3::public."WebhookDeliveryStatus",
           attempts = attempts + 1,
           http_status = $4,
           last_error = $5,
           updated_at = now()
       WHERE organization_id = $1
         AND id = $2
         AND status <> 'DELIVERED'`,
      [
        params.organizationId,
        params.deliveryId,
        params.status,
        params.httpStatus,
        params.lastError.slice(0, 500),
      ],
    );
  }
}
