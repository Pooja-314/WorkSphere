import type { PoolClient } from 'pg';

export interface WebhookEndpointRow {
  id: string;
  organization_id: string;
  name: string;
  url: string;
  subscribed_events: string[];
  secret_ciphertext: string;
  secret_key_version: number;
  secret_prefix: string;
  secret_rotated_at: Date | null;
  is_active: boolean;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookDeliveryRow {
  id: string;
  organization_id: string;
  webhook_endpoint_id: string;
  event_id: string;
  event_type: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'DELIVERED' | 'FAILED' | 'DEAD_LETTER';
  attempts: number;
  replay_count: number;
  http_status: number | null;
  last_error: string | null;
  delivered_at: Date | null;
  last_replayed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface PublicWebhookEndpoint {
  id: string;
  organizationId: string;
  name: string;
  url: string;
  subscribedEvents: string[];
  secretPrefix: string;
  secretKeyVersion: number;
  secretRotatedAt: string | null;
  isActive: boolean;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicWebhookDelivery {
  id: string;
  organizationId: string;
  webhookEndpointId: string;
  eventId: string;
  eventType: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'DELIVERED' | 'FAILED' | 'DEAD_LETTER';
  attempts: number;
  replayCount: number;
  httpStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  lastReplayedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toPublicWebhookEndpoint(row: WebhookEndpointRow): PublicWebhookEndpoint {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    url: row.url,
    subscribedEvents: row.subscribed_events,
    secretPrefix: row.secret_prefix,
    secretKeyVersion: row.secret_key_version,
    secretRotatedAt: row.secret_rotated_at ? row.secret_rotated_at.toISOString() : null,
    isActive: row.is_active,
    deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toPublicWebhookDelivery(row: WebhookDeliveryRow): PublicWebhookDelivery {
  return {
    id: row.id,
    organizationId: row.organization_id,
    webhookEndpointId: row.webhook_endpoint_id,
    eventId: row.event_id,
    eventType: row.event_type,
    idempotencyKey: row.idempotency_key,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    replayCount: row.replay_count,
    httpStatus: row.http_status,
    lastError: row.last_error,
    deliveredAt: row.delivered_at ? row.delivered_at.toISOString() : null,
    lastReplayedAt: row.last_replayed_at ? row.last_replayed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const ENDPOINT_COLUMNS = `
  id, organization_id, name, url, subscribed_events,
  secret_ciphertext, secret_key_version, secret_prefix, secret_rotated_at,
  is_active, deleted_at, created_at, updated_at
`;

const DELIVERY_COLUMNS = `
  id, organization_id, webhook_endpoint_id, event_id, event_type,
  idempotency_key, payload, status, attempts, replay_count,
  http_status, last_error, delivered_at, last_replayed_at, created_at, updated_at
`;

export class WebhookRepository {
  async createEndpoint(
    client: PoolClient,
    params: {
      id: string;
      organizationId: string;
      name: string;
      url: string;
      subscribedEvents: string[];
      secretCiphertext: string;
      secretKeyVersion: number;
      secretPrefix: string;
      isActive: boolean;
      authorizedById: string;
    },
  ): Promise<WebhookEndpointRow> {
    const res = await client.query<WebhookEndpointRow>(
      `INSERT INTO public.webhook_endpoints (
         id, organization_id, name, url, subscribed_events,
         secret_ciphertext, secret_key_version, secret_prefix, is_active,
         authorized_by_id, updated_at
       )
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, now())
       RETURNING ${ENDPOINT_COLUMNS}`,
      [
        params.id,
        params.organizationId,
        params.name,
        params.url,
        params.subscribedEvents,
        params.secretCiphertext,
        params.secretKeyVersion,
        params.secretPrefix,
        params.isActive,
        params.authorizedById,
      ],
    );
    return res.rows[0]!;
  }

  async listEndpoints(
    client: PoolClient,
    organizationId: string,
    options: { includeDeleted: boolean; limit: number; offset: number },
  ): Promise<{ items: WebhookEndpointRow[]; total: number }> {
    const deletedFilter = options.includeDeleted ? '' : 'AND deleted_at IS NULL';
    const [itemsRes, countRes] = await Promise.all([
      client.query<WebhookEndpointRow>(
        `SELECT ${ENDPOINT_COLUMNS}
         FROM public.webhook_endpoints
         WHERE organization_id = $1 ${deletedFilter}
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [organizationId, options.limit, options.offset],
      ),
      client.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM public.webhook_endpoints
         WHERE organization_id = $1 ${deletedFilter}`,
        [organizationId],
      ),
    ]);
    return { items: itemsRes.rows, total: countRes.rows[0]?.total ?? 0 };
  }

  async findEndpointById(
    client: PoolClient,
    organizationId: string,
    webhookId: string,
    options?: { forUpdate?: boolean },
  ): Promise<WebhookEndpointRow | null> {
    const lockClause = options?.forUpdate ? 'FOR UPDATE' : '';
    const res = await client.query<WebhookEndpointRow>(
      `SELECT ${ENDPOINT_COLUMNS}
       FROM public.webhook_endpoints
       WHERE organization_id = $1 AND id = $2
       ${lockClause}`,
      [organizationId, webhookId],
    );
    return res.rows[0] ?? null;
  }

  /** Whoever changes the address or turns the endpoint back on becomes responsible for it. */
  async updateEndpoint(
    client: PoolClient,
    organizationId: string,
    webhookId: string,
    actorId: string,
    patch: {
      name?: string;
      url?: string;
      subscribedEvents?: string[];
      isActive?: boolean;
    },
  ): Promise<WebhookEndpointRow | null> {
    const setClauses: string[] = [];
    const values: unknown[] = [organizationId, webhookId];
    let idx = 3;

    if (patch.name !== undefined) {
      setClauses.push(`name = $${idx++}`);
      values.push(patch.name);
    }
    if (patch.url !== undefined) {
      setClauses.push(`url = $${idx++}`);
      values.push(patch.url);
    }
    if (patch.subscribedEvents !== undefined) {
      setClauses.push(`subscribed_events = $${idx++}::text[]`);
      values.push(patch.subscribedEvents);
    }
    if (patch.isActive !== undefined) {
      setClauses.push(`is_active = $${idx++}`);
      values.push(patch.isActive);
    }
    const takesOver: string[] = [];
    if (patch.url !== undefined) {
      values.push(patch.url);
      takesOver.push(`url IS DISTINCT FROM $${idx++}`);
    }
    if (patch.isActive === true) {
      takesOver.push('is_active = false');
    }
    if (takesOver.length > 0) {
      setClauses.push(
        `authorized_by_id = CASE WHEN ${takesOver.join(' OR ')} THEN $${idx++}::uuid ELSE authorized_by_id END`,
      );
      values.push(actorId);
    }
    setClauses.push('updated_at = now()');

    const res = await client.query<WebhookEndpointRow>(
      `UPDATE public.webhook_endpoints
       SET ${setClauses.join(', ')}
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING ${ENDPOINT_COLUMNS}`,
      values,
    );
    return res.rows[0] ?? null;
  }

  async softDeleteEndpoint(
    client: PoolClient,
    organizationId: string,
    webhookId: string,
  ): Promise<WebhookEndpointRow | null> {
    const res = await client.query<WebhookEndpointRow>(
      `UPDATE public.webhook_endpoints
       SET is_active = false, deleted_at = now(), updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING ${ENDPOINT_COLUMNS}`,
      [organizationId, webhookId],
    );
    return res.rows[0] ?? null;
  }

  async updateEndpointSecret(
    client: PoolClient,
    params: {
      organizationId: string;
      webhookId: string;
      secretCiphertext: string;
      secretKeyVersion: number;
      secretPrefix?: string;
      markRotated: boolean;
    },
  ): Promise<WebhookEndpointRow | null> {
    const res = await client.query<WebhookEndpointRow>(
      `UPDATE public.webhook_endpoints
       SET secret_ciphertext = $3,
           secret_key_version = $4,
           secret_prefix = COALESCE($5, secret_prefix),
           secret_rotated_at = CASE WHEN $6 THEN now() ELSE secret_rotated_at END,
           updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
       RETURNING ${ENDPOINT_COLUMNS}`,
      [
        params.organizationId,
        params.webhookId,
        params.secretCiphertext,
        params.secretKeyVersion,
        params.secretPrefix ?? null,
        params.markRotated,
      ],
    );
    return res.rows[0] ?? null;
  }

  async listDeliveriesByEndpoint(
    client: PoolClient,
    organizationId: string,
    webhookId: string,
    options: { status?: string; limit: number; offset: number },
  ): Promise<{ items: WebhookDeliveryRow[]; total: number }> {
    const params: unknown[] = [organizationId, webhookId];
    let statusFilter = '';
    if (options.status) {
      statusFilter = 'AND status = $3::public."WebhookDeliveryStatus"';
      params.push(options.status);
    }

    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const [itemsRes, countRes] = await Promise.all([
      client.query<WebhookDeliveryRow>(
        `SELECT ${DELIVERY_COLUMNS}
         FROM public.webhook_deliveries
         WHERE organization_id = $1 AND webhook_endpoint_id = $2 ${statusFilter}
         ORDER BY created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...params, options.limit, options.offset],
      ),
      client.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM public.webhook_deliveries
         WHERE organization_id = $1 AND webhook_endpoint_id = $2 ${statusFilter}`,
        params,
      ),
    ]);

    return { items: itemsRes.rows, total: countRes.rows[0]?.total ?? 0 };
  }

  async findDeliveryById(
    client: PoolClient,
    organizationId: string,
    deliveryId: string,
    options?: { forUpdate?: boolean },
  ): Promise<WebhookDeliveryRow | null> {
    const lockClause = options?.forUpdate ? 'FOR UPDATE' : '';
    const res = await client.query<WebhookDeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS}
       FROM public.webhook_deliveries
       WHERE organization_id = $1 AND id = $2
       ${lockClause}`,
      [organizationId, deliveryId],
    );
    return res.rows[0] ?? null;
  }

  async markDeliveryPendingForReplay(
    client: PoolClient,
    organizationId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRow> {
    const res = await client.query<WebhookDeliveryRow>(
      `UPDATE public.webhook_deliveries
       SET status = 'PENDING',
           replay_count = replay_count + 1,
           last_replayed_at = now(),
           updated_at = now()
       WHERE organization_id = $1 AND id = $2
       RETURNING ${DELIVERY_COLUMNS}`,
      [organizationId, deliveryId],
    );
    return res.rows[0]!;
  }

  async insertReplayOutboxEvent(
    client: PoolClient,
    params: {
      organizationId: string;
      deliveryId: string;
      webhookEndpointId: string;
      replayCount: number;
      correlationId: string;
    },
  ): Promise<void> {
    const idempotencyKey = `webhook.delivery_replayed:${params.deliveryId}:r${params.replayCount}`;
    await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key, status, attempts
       )
       VALUES ($1, 'webhook.delivery_replayed', 'webhook_delivery', $2, $3::jsonb, $4, $5, 'PENDING', 0)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        params.organizationId,
        params.deliveryId,
        JSON.stringify({
          organizationId: params.organizationId,
          deliveryId: params.deliveryId,
          webhookEndpointId: params.webhookEndpointId,
          replayCount: params.replayCount,
        }),
        params.correlationId,
        idempotencyKey,
      ],
    );
  }

  async insertAuditLog(
    client: PoolClient,
    params: {
      organizationId: string;
      actorUserId: string;
      action: string;
      resourceType: string;
      resourceId: string;
      metadata: Record<string, unknown>;
      correlationId: string;
      ipAddress: string | null;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO public.audit_logs (
         organization_id, actor_id, action, resource_type, resource_id,
         metadata, correlation_id, ip_address
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        params.organizationId,
        params.actorUserId,
        params.action,
        params.resourceType,
        params.resourceId,
        JSON.stringify(params.metadata),
        params.correlationId,
        params.ipAddress,
      ],
    );
  }
}
