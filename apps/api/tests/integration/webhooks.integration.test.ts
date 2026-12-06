import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';
import {
  decryptWebhookSecret,
  parseWebhookEncryptionKeyring,
} from '../../src/lib/webhookCrypto.js';
import { resolveApiWebhookKeyring } from '../../src/modules/webhooks/webhook.service.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    alphaAuditor: '10000000-0000-4000-8000-000000000014',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
} as const;

const KEY_V1 = 'k1_worksphere_test_webhook_encryption_key_version_one_32plus';
const KEY_V2 = 'k2_worksphere_test_webhook_encryption_key_version_two_32plus';

describe('Phase 4 Batch 4D — Webhooks API, Keyring Rotation & Manual Replay Suite', () => {
  const envV1 = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    WEBHOOK_ENCRYPTION_KEYS: `1:${KEY_V1}`,
    WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION: '1',
  });
  const envV2 = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    WEBHOOK_ENCRYPTION_KEYS: `1:${KEY_V1},2:${KEY_V2}`,
    WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION: '2',
  });

  const logger = createLogger('silent', 'test');
  let dbPools: DbPools;
  let appV1: ReturnType<typeof createApp>;
  let appV2: ReturnType<typeof createApp>;

  const tokenFor = (userId: string) =>
    signAccessToken({ userId, isPlatformAdmin: false }, envV1.JWT_ACCESS_SECRET, '15m').token;

  const ownerToken = tokenFor(IDS.users.alphaOwner);
  const pmToken = tokenFor(IDS.users.alphaPm);
  const memberToken = tokenFor(IDS.users.alphaMember);
  const auditorToken = tokenFor(IDS.users.alphaAuditor);
  const betaOwnerToken = tokenFor(IDS.users.betaOwner);

  beforeAll(async () => {
    dbPools = createDbPools(envV1);
    appV1 = createApp({ env: envV1, dbPools, logger });
    appV2 = createApp({ env: envV2, dbPools, logger });
  });

  afterAll(async () => {
    await dbPools.closeAll();
  });

  it('enforces CRUD, one-time secret confidentiality, RBAC, SSRF rejection, and tenant isolation', async () => {
    // 1. SSRF-blocked URLs rejected at registration
    for (const badUrl of [
      'http://127.0.0.1:8080/hook',
      'http://localhost/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://[::1]/hook',
      'https://user:pass@hooks.example.com/hook',
    ]) {
      const badRes = await request(appV1)
        .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          name: 'Blocked SSRF Endpoint',
          url: badUrl,
          subscribedEvents: ['task.created'],
        });
      expect(badRes.status).toBe(400);
    }

    // 2. RBAC: TEAM_MEMBER and AUDITOR cannot create webhook endpoints
    const memberCreate = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({
        name: 'Member Attempt',
        url: 'https://hooks.example.com/member',
        subscribedEvents: ['task.created'],
      });
    expect(memberCreate.status).toBe(403);

    const auditorCreate = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks`)
      .set('Authorization', `Bearer ${auditorToken}`)
      .send({
        name: 'Auditor Attempt',
        url: 'https://hooks.example.com/auditor',
        subscribedEvents: ['task.created'],
      });
    expect(auditorCreate.status).toBe(403);

    // 3. OWNER creates endpoint -> signingSecret returned ONCE
    const createRes = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: `Primary Hook ${crypto.randomBytes(3).toString('hex')}`,
        url: 'https://hooks.example.com/worksphere',
        subscribedEvents: ['task.created', 'task.overdue'],
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.signingSecret).toMatch(/^whsec_/);
    expect(createRes.body.endpoint.secretKeyVersion).toBe(1);
    expect(createRes.body.endpoint.secretCiphertext).toBeUndefined();

    const webhookId: string = createRes.body.endpoint.id;
    const initialSecret: string = createRes.body.signingSecret;

    // 4. Subsequent GET / list NEVER expose plaintext secret or ciphertext
    const getRes = await request(appV1)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.endpoint.id).toBe(webhookId);
    expect(getRes.body.signingSecret).toBeUndefined();
    expect(getRes.body.endpoint.secretCiphertext).toBeUndefined();
    expect(JSON.stringify(getRes.body)).not.toContain(initialSecret);

    // TEAM_MEMBER cannot read webhook endpoints
    const memberGet = await request(appV1)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(memberGet.status).toBe(403);

    // Cross-tenant Org Beta cannot read Org Alpha endpoint
    const betaGet = await request(appV1)
      .get(`/api/v1/organizations/${IDS.orgs.beta}/webhooks/${webhookId}`)
      .set('Authorization', `Bearer ${betaOwnerToken}`);
    expect(betaGet.status).toBe(404);

    // 5. PROJECT_MANAGER updates subscriptions
    const patchRes = await request(appV1)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}`)
      .set('Authorization', `Bearer ${pmToken}`)
      .send({ subscribedEvents: ['task.created', 'task.status_changed', 'task.overdue'] });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.endpoint.subscribedEvents).toEqual([
      'task.created',
      'task.status_changed',
      'task.overdue',
    ]);

    // 6. Verify audit_logs never contain plaintext secret
    const auditRows = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query<{ action: string; metadata: Record<string, unknown> }>(
          `SELECT action, metadata FROM public.audit_logs
           WHERE organization_id = $1 AND resource_id = $2`,
          [IDS.orgs.alpha, webhookId],
        ),
    );
    expect(auditRows.rowCount).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(auditRows.rows)).not.toContain(initialSecret);

    // 7. Transactional re-encryption from v1 -> v2 preserves exact plaintext secret
    const reencryptRes = await request(appV2)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}/reencrypt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(reencryptRes.status).toBe(200);
    expect(reencryptRes.body.previousKeyVersion).toBe(1);
    expect(reencryptRes.body.newKeyVersion).toBe(2);
    expect(reencryptRes.body.endpoint.secretKeyVersion).toBe(2);
    expect(reencryptRes.body.signingSecret).toBeUndefined();

    const storedAfterReencrypt = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query<{ secret_ciphertext: string; secret_key_version: number }>(
          `SELECT secret_ciphertext, secret_key_version FROM public.webhook_endpoints WHERE id = $1`,
          [webhookId],
        ),
    );
    const v2Keyring = parseWebhookEncryptionKeyring(`2:${KEY_V2}`, 2);
    const decryptedWithV2Only = decryptWebhookSecret(
      storedAfterReencrypt.rows[0]!.secret_ciphertext,
      storedAfterReencrypt.rows[0]!.secret_key_version,
      IDS.orgs.alpha,
      webhookId,
      v2Keyring,
    );
    expect(decryptedWithV2Only).toBe(initialSecret);

    // 8. Transactional secret rotation generates a brand-new secret under active key v2
    const rotateRes = await request(appV2)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}/rotate-secret`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(rotateRes.status).toBe(200);
    expect(rotateRes.body.signingSecret).toMatch(/^whsec_/);
    expect(rotateRes.body.signingSecret).not.toBe(initialSecret);
    expect(rotateRes.body.endpoint.secretRotatedAt).not.toBeNull();

    // 9. Soft deletion disables endpoint and preserves history
    const delRes = await request(appV2)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.endpoint.isActive).toBe(false);
    expect(delRes.body.endpoint.deletedAt).not.toBeNull();
  });

  it('supports delivery history and authorized manual replay with transactional audit + outbox', async () => {
    const createRes = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: `Replay Hook ${crypto.randomBytes(3).toString('hex')}`,
        url: 'https://hooks.example.com/replay-test',
        subscribedEvents: ['task.created'],
      });
    expect(createRes.status).toBe(201);
    const webhookId: string = createRes.body.endpoint.id;

    // Seed a DEAD_LETTER delivery and a DELIVERED delivery under tenant RLS
    const { deadLetterId, deliveredId } = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (c) => {
        const dlRes = await c.query<{ id: string }>(
          `INSERT INTO public.webhook_deliveries (
             organization_id, webhook_endpoint_id, event_id, event_type,
             idempotency_key, payload, status, attempts, replay_count, last_error, updated_at
           )
           VALUES ($1, $2, $3, 'task.created', $4, '{"task":"1"}'::jsonb, 'DEAD_LETTER', 5, 0, 'HTTP 503', now())
           RETURNING id`,
          [
            IDS.orgs.alpha,
            webhookId,
            `evt-dl-${crypto.randomUUID()}`,
            `idem-dl-${crypto.randomUUID()}`,
          ],
        );
        const okRes = await c.query<{ id: string }>(
          `INSERT INTO public.webhook_deliveries (
             organization_id, webhook_endpoint_id, event_id, event_type,
             idempotency_key, payload, status, attempts, replay_count, http_status, delivered_at, updated_at
           )
           VALUES ($1, $2, $3, 'task.created', $4, '{"task":"2"}'::jsonb, 'DELIVERED', 1, 0, 200, now(), now())
           RETURNING id`,
          [
            IDS.orgs.alpha,
            webhookId,
            `evt-ok-${crypto.randomUUID()}`,
            `idem-ok-${crypto.randomUUID()}`,
          ],
        );
        return { deadLetterId: dlRes.rows[0]!.id, deliveredId: okRes.rows[0]!.id };
      },
    );

    // AUDITOR can read delivery history but CANNOT replay
    const listDelRes = await request(appV1)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}/deliveries`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(listDelRes.status).toBe(200);
    expect(listDelRes.body.total).toBe(2);

    const auditorReplay = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/deliveries/${deadLetterId}/replay`)
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(auditorReplay.status).toBe(403);

    // Replaying DELIVERED returns 409 Conflict
    const replayDelivered = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/deliveries/${deliveredId}/replay`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(replayDelivered.status).toBe(409);

    // Authorized manual replay of DEAD_LETTER -> 202 Accepted
    const replayRes = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/deliveries/${deadLetterId}/replay`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(replayRes.status).toBe(202);
    expect(replayRes.body.delivery.status).toBe('PENDING');
    expect(replayRes.body.delivery.replayCount).toBe(1);
    expect(replayRes.body.delivery.attempts).toBe(5);
    expect(replayRes.body.delivery.lastReplayedAt).not.toBeNull();

    // Verify transactional audit log + durable outbox event were both written
    const verification = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      async (c) => {
        const audit = await c.query<{ action: string }>(
          `SELECT action FROM public.audit_logs
           WHERE organization_id = $1 AND resource_id = $2 AND action = 'WEBHOOK_DELIVERY_REPLAYED'`,
          [IDS.orgs.alpha, deadLetterId],
        );
        const outbox = await c.query<{
          event_type: string;
          idempotency_key: string;
          status: string;
        }>(
          `SELECT event_type, idempotency_key, status FROM public.outbox_events
           WHERE organization_id = $1 AND idempotency_key = $2`,
          [IDS.orgs.alpha, `webhook.delivery_replayed:${deadLetterId}:r1`],
        );
        return { auditCount: audit.rowCount, outboxRow: outbox.rows[0] ?? null };
      },
    );
    expect(verification.auditCount).toBe(1);
    expect(verification.outboxRow).toEqual({
      event_type: 'webhook.delivery_replayed',
      idempotency_key: `webhook.delivery_replayed:${deadLetterId}:r1`,
      status: 'PENDING',
    });

    // Replaying an already-PENDING delivery returns 409 Conflict
    const doubleReplay = await request(appV1)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/deliveries/${deadLetterId}/replay`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(doubleReplay.status).toBe(409);

    // Clean up soft-delete endpoint
    await request(appV1)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/webhooks/${webhookId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
  });

  it('uses the shared development keyring fallback when WEBHOOK_ENCRYPTION_KEYS is omitted and fails closed in production', () => {
    const devEnv = parseEnv({
      ...process.env,
      NODE_ENV: 'development',
      WEBHOOK_ENCRYPTION_KEYS: undefined,
    });
    const apiFallback = resolveApiWebhookKeyring(devEnv);
    const sharedDevKey = crypto
      .createHash('sha256')
      .update('worksphere-local-dev-webhook-keyring-v1')
      .digest('hex');
    const workerEquivalent = parseWebhookEncryptionKeyring(`1:${sharedDevKey}`, 1, {
      allowPlaceholders: true,
    });

    expect(apiFallback.activeVersion).toBe(1);
    expect(apiFallback.keys.get(1)?.equals(workerEquivalent.keys.get(1)!)).toBe(true);

    expect(() =>
      parseEnv({
        ...process.env,
        NODE_ENV: 'production',
        COOKIE_SECURE: 'true',
        WEBHOOK_ENCRYPTION_KEYS: undefined,
      }),
    ).toThrow(/WEBHOOK_ENCRYPTION_KEYS is required when NODE_ENV=production/);
  });
});
