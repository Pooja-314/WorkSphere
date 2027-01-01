import crypto from 'node:crypto';
import type { AppEnv } from '../../config/env.js';
import type { DbPools } from '../../db/dbPools.js';
import { ConflictError, NotFoundError, ValidationError } from '../../lib/errors.js';
import { assertSafeWebhookRegistrationUrl } from '../../lib/ssrfGuard.js';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSigningSecret,
  parseWebhookEncryptionKeyring,
  type WebhookEncryptionKeyring,
} from '../../lib/webhookCrypto.js';
import {
  toPublicWebhookDelivery,
  toPublicWebhookEndpoint,
  WebhookRepository,
  type PublicWebhookDelivery,
  type PublicWebhookEndpoint,
} from './webhook.repository.js';
import type {
  CreateWebhookInput,
  ListDeliveriesQuery,
  ListWebhooksQuery,
  UpdateWebhookInput,
} from './webhook.schemas.js';

export interface RequestAuditMeta {
  actorUserId: string;
  correlationId: string;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface WebhookServiceOptions {
  keyring?: WebhookEncryptionKeyring;
  allowLoopbackForTest?: boolean;
}

export function resolveApiWebhookKeyring(env: AppEnv): WebhookEncryptionKeyring {
  if (env.WEBHOOK_ENCRYPTION_KEYS) {
    return parseWebhookEncryptionKeyring(
      env.WEBHOOK_ENCRYPTION_KEYS,
      env.WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION,
      { allowPlaceholders: env.NODE_ENV !== 'production' },
    );
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('WEBHOOK_ENCRYPTION_KEYS is required in production');
  }
  // Dev/test fallback when WEBHOOK_ENCRYPTION_KEYS is not explicitly set in local .env
  // Matches worker's local dev/test fallback so API-encrypted secrets decrypt cleanly in local dev.
  const fallbackKey = crypto
    .createHash('sha256')
    .update('worksphere-local-dev-webhook-keyring-v1')
    .digest('hex');
  return parseWebhookEncryptionKeyring(`1:${fallbackKey}`, 1, { allowPlaceholders: true });
}

export class WebhookService {
  private readonly repo: WebhookRepository;
  private readonly keyring: WebhookEncryptionKeyring;
  private readonly allowLoopbackForTest: boolean;

  constructor(
    private readonly dbPools: DbPools,
    env: AppEnv,
    options?: WebhookServiceOptions,
    repo?: WebhookRepository,
  ) {
    this.repo = repo ?? new WebhookRepository();
    this.keyring = options?.keyring ?? resolveApiWebhookKeyring(env);
    this.allowLoopbackForTest = options?.allowLoopbackForTest === true && env.NODE_ENV === 'test';
  }

  async createEndpoint(
    organizationId: string,
    input: CreateWebhookInput,
    meta: RequestAuditMeta,
  ): Promise<{ endpoint: PublicWebhookEndpoint; signingSecret: string }> {
    const safeUrl = assertSafeWebhookRegistrationUrl(input.url, {
      allowLoopbackForTest: this.allowLoopbackForTest,
    });
    const endpointId = crypto.randomUUID();
    const { secret, prefix } = generateWebhookSigningSecret();
    const { ciphertext, keyVersion } = encryptWebhookSecret(
      secret,
      organizationId,
      endpointId,
      this.keyring,
    );

    const row = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: meta.actorUserId },
      async (client) => {
        const created = await this.repo.createEndpoint(client, {
          id: endpointId,
          organizationId,
          name: input.name,
          url: safeUrl,
          subscribedEvents: input.subscribedEvents,
          secretCiphertext: ciphertext,
          secretKeyVersion: keyVersion,
          secretPrefix: prefix,
          isActive: input.isActive,
          authorizedById: meta.actorUserId,
        });

        await this.repo.insertAuditLog(client, {
          organizationId,
          actorUserId: meta.actorUserId,
          action: 'WEBHOOK_ENDPOINT_CREATED',
          resourceType: 'webhook_endpoint',
          resourceId: created.id,
          metadata: {
            name: created.name,
            subscribedEvents: created.subscribed_events,
            secretKeyVersion: created.secret_key_version,
            isActive: created.is_active,
          },
          correlationId: meta.correlationId,
          ipAddress: meta.ipAddress,
        });

        return created;
      },
    );

    return { endpoint: toPublicWebhookEndpoint(row), signingSecret: secret };
  }

  async listEndpoints(
    organizationId: string,
    actorUserId: string,
    query: ListWebhooksQuery,
  ): Promise<{ items: PublicWebhookEndpoint[]; total: number; limit: number; offset: number }> {
    const result = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: actorUserId },
      (client) =>
        this.repo.listEndpoints(client, organizationId, {
          includeDeleted: query.includeDeleted,
          limit: query.limit,
          offset: query.offset,
        }),
    );

    return {
      items: result.items.map(toPublicWebhookEndpoint),
      total: result.total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  async getEndpoint(
    organizationId: string,
    webhookId: string,
    actorUserId: string,
  ): Promise<PublicWebhookEndpoint> {
    const row = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: actorUserId },
      (client) => this.repo.findEndpointById(client, organizationId, webhookId),
    );
    if (!row) {
      throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
    }
    return toPublicWebhookEndpoint(row);
  }

  async updateEndpoint(
    organizationId: string,
    webhookId: string,
    input: UpdateWebhookInput,
    meta: RequestAuditMeta,
  ): Promise<PublicWebhookEndpoint> {
    const safeUrl =
      input.url !== undefined
        ? assertSafeWebhookRegistrationUrl(input.url, {
            allowLoopbackForTest: this.allowLoopbackForTest,
          })
        : undefined;

    const updated = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: meta.actorUserId },
      async (client) => {
        const row = await this.repo.updateEndpoint(
          client,
          organizationId,
          webhookId,
          meta.actorUserId,
          {
            name: input.name,
            url: safeUrl,
            subscribedEvents: input.subscribedEvents,
            isActive: input.isActive,
          },
        );
        if (!row) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }

        await this.repo.insertAuditLog(client, {
          organizationId,
          actorUserId: meta.actorUserId,
          action: 'WEBHOOK_ENDPOINT_UPDATED',
          resourceType: 'webhook_endpoint',
          resourceId: row.id,
          metadata: {
            name: row.name,
            subscribedEvents: row.subscribed_events,
            isActive: row.is_active,
          },
          correlationId: meta.correlationId,
          ipAddress: meta.ipAddress,
        });

        return row;
      },
    );

    return toPublicWebhookEndpoint(updated);
  }

  async deleteEndpoint(
    organizationId: string,
    webhookId: string,
    meta: RequestAuditMeta,
  ): Promise<PublicWebhookEndpoint> {
    const deleted = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: meta.actorUserId },
      async (client) => {
        const row = await this.repo.softDeleteEndpoint(client, organizationId, webhookId);
        if (!row) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }

        await this.repo.insertAuditLog(client, {
          organizationId,
          actorUserId: meta.actorUserId,
          action: 'WEBHOOK_ENDPOINT_DELETED',
          resourceType: 'webhook_endpoint',
          resourceId: row.id,
          metadata: {
            name: row.name,
            softDeleted: true,
          },
          correlationId: meta.correlationId,
          ipAddress: meta.ipAddress,
        });

        return row;
      },
    );

    return toPublicWebhookEndpoint(deleted);
  }

  async rotateSecret(
    organizationId: string,
    webhookId: string,
    meta: RequestAuditMeta,
  ): Promise<{ endpoint: PublicWebhookEndpoint; signingSecret: string }> {
    const { secret, prefix } = generateWebhookSigningSecret();
    const { ciphertext, keyVersion } = encryptWebhookSecret(
      secret,
      organizationId,
      webhookId,
      this.keyring,
    );

    const updated = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: meta.actorUserId },
      async (client) => {
        const existing = await this.repo.findEndpointById(client, organizationId, webhookId, {
          forUpdate: true,
        });
        if (!existing || existing.deleted_at !== null) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }

        const row = await this.repo.updateEndpointSecret(client, {
          organizationId,
          webhookId,
          secretCiphertext: ciphertext,
          secretKeyVersion: keyVersion,
          secretPrefix: prefix,
          markRotated: true,
        });
        if (!row) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }

        await this.repo.insertAuditLog(client, {
          organizationId,
          actorUserId: meta.actorUserId,
          action: 'WEBHOOK_SECRET_ROTATED',
          resourceType: 'webhook_endpoint',
          resourceId: row.id,
          metadata: {
            previousKeyVersion: existing.secret_key_version,
            newKeyVersion: row.secret_key_version,
            secretPrefix: row.secret_prefix,
          },
          correlationId: meta.correlationId,
          ipAddress: meta.ipAddress,
        });

        return row;
      },
    );

    return { endpoint: toPublicWebhookEndpoint(updated), signingSecret: secret };
  }

  async reencryptSecret(
    organizationId: string,
    webhookId: string,
    meta: RequestAuditMeta,
  ): Promise<{
    endpoint: PublicWebhookEndpoint;
    previousKeyVersion: number;
    newKeyVersion: number;
  }> {
    return this.dbPools.appDb.withTenantTx(
      { organizationId, userId: meta.actorUserId },
      async (client) => {
        const existing = await this.repo.findEndpointById(client, organizationId, webhookId, {
          forUpdate: true,
        });
        if (!existing || existing.deleted_at !== null) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }

        let plaintextSecret: string;
        try {
          plaintextSecret = decryptWebhookSecret(
            existing.secret_ciphertext,
            existing.secret_key_version,
            organizationId,
            webhookId,
            this.keyring,
          );
        } catch (err) {
          throw new ValidationError(
            err instanceof Error
              ? err.message
              : 'Unable to decrypt webhook secret with current keyring',
          );
        }

        const { ciphertext, keyVersion } = encryptWebhookSecret(
          plaintextSecret,
          organizationId,
          webhookId,
          this.keyring,
        );

        const row = await this.repo.updateEndpointSecret(client, {
          organizationId,
          webhookId,
          secretCiphertext: ciphertext,
          secretKeyVersion: keyVersion,
          markRotated: false,
        });
        if (!row) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }

        await this.repo.insertAuditLog(client, {
          organizationId,
          actorUserId: meta.actorUserId,
          action: 'WEBHOOK_SECRET_REENCRYPTED',
          resourceType: 'webhook_endpoint',
          resourceId: row.id,
          metadata: {
            previousKeyVersion: existing.secret_key_version,
            newKeyVersion: row.secret_key_version,
          },
          correlationId: meta.correlationId,
          ipAddress: meta.ipAddress,
        });

        return {
          endpoint: toPublicWebhookEndpoint(row),
          previousKeyVersion: existing.secret_key_version,
          newKeyVersion: row.secret_key_version,
        };
      },
    );
  }

  async listDeliveries(
    organizationId: string,
    webhookId: string,
    actorUserId: string,
    query: ListDeliveriesQuery,
  ): Promise<{ items: PublicWebhookDelivery[]; total: number; limit: number; offset: number }> {
    const result = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: actorUserId },
      async (client) => {
        const endpoint = await this.repo.findEndpointById(client, organizationId, webhookId);
        if (!endpoint) {
          throw new NotFoundError('Webhook endpoint not found', 'WEBHOOK_NOT_FOUND');
        }
        return this.repo.listDeliveriesByEndpoint(client, organizationId, webhookId, {
          status: query.status,
          limit: query.limit,
          offset: query.offset,
        });
      },
    );

    return {
      items: result.items.map(toPublicWebhookDelivery),
      total: result.total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  async getDelivery(
    organizationId: string,
    deliveryId: string,
    actorUserId: string,
  ): Promise<PublicWebhookDelivery> {
    const row = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: actorUserId },
      (client) => this.repo.findDeliveryById(client, organizationId, deliveryId),
    );
    if (!row) {
      throw new NotFoundError('Webhook delivery not found', 'WEBHOOK_DELIVERY_NOT_FOUND');
    }
    return toPublicWebhookDelivery(row);
  }

  /**
   * Authorized manual replay of a FAILED or DEAD_LETTER delivery.
   * Atomically locks the delivery row (`FOR UPDATE`), transitions to PENDING
   * with `replay_count + 1` and `last_replayed_at = now()`, writes a tenant
   * audit log, and inserts a durable `webhook.delivery_replayed` outbox row so
   * even a Redis outage cannot strand the PENDING replay.
   */
  async replayDelivery(
    organizationId: string,
    deliveryId: string,
    meta: RequestAuditMeta,
  ): Promise<PublicWebhookDelivery> {
    const updated = await this.dbPools.appDb.withTenantTx(
      { organizationId, userId: meta.actorUserId },
      async (client) => {
        const delivery = await this.repo.findDeliveryById(client, organizationId, deliveryId, {
          forUpdate: true,
        });
        if (!delivery) {
          throw new NotFoundError('Webhook delivery not found', 'WEBHOOK_DELIVERY_NOT_FOUND');
        }

        if (delivery.status === 'DELIVERED') {
          throw new ConflictError(
            'Cannot replay a delivery that has already been delivered',
            'DELIVERY_ALREADY_DELIVERED',
          );
        }
        if (delivery.status === 'PENDING') {
          throw new ConflictError(
            'Delivery is already pending dispatch',
            'DELIVERY_ALREADY_PENDING',
          );
        }

        const endpoint = await this.repo.findEndpointById(
          client,
          organizationId,
          delivery.webhook_endpoint_id,
        );
        if (!endpoint || !endpoint.is_active || endpoint.deleted_at !== null) {
          throw new ConflictError(
            'Cannot replay delivery for an inactive or deleted webhook endpoint',
            'WEBHOOK_ENDPOINT_INACTIVE',
          );
        }

        const replayed = await this.repo.markDeliveryPendingForReplay(
          client,
          organizationId,
          deliveryId,
        );

        await this.repo.insertAuditLog(client, {
          organizationId,
          actorUserId: meta.actorUserId,
          action: 'WEBHOOK_DELIVERY_REPLAYED',
          resourceType: 'webhook_delivery',
          resourceId: replayed.id,
          metadata: {
            webhookEndpointId: replayed.webhook_endpoint_id,
            previousStatus: delivery.status,
            replayCount: replayed.replay_count,
            attempts: replayed.attempts,
          },
          correlationId: meta.correlationId,
          ipAddress: meta.ipAddress,
        });

        await this.repo.insertReplayOutboxEvent(client, {
          organizationId,
          deliveryId: replayed.id,
          webhookEndpointId: replayed.webhook_endpoint_id,
          replayCount: replayed.replay_count,
          correlationId: meta.correlationId,
        });

        return replayed;
      },
    );

    return toPublicWebhookDelivery(updated);
  }
}
