import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { SEED_IDS } from '../../prisma/seed-constants.js';

function validateLocalDbUrl(envKey: string, expectedUser: string): string {
  const raw = process.env[envKey];
  if (!raw) {
    throw new Error(`REFUSED: ${envKey} must be set in local .env.`);
  }
  const parsed = new URL(raw);
  const actualUser = decodeURIComponent(parsed.username);
  if (
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
    parsed.port !== '5432' ||
    parsed.pathname !== '/worksphere' ||
    actualUser !== expectedUser
  ) {
    throw new Error(
      `REFUSED: ${envKey} must target ${expectedUser}@127.0.0.1:5432/worksphere, got ${actualUser}@${parsed.hostname}:${parsed.port}${parsed.pathname}`,
    );
  }
  return raw;
}

const ROOT_DIR = process.cwd();
const MIGRATION_0005_PATH = path.join(
  ROOT_DIR,
  'prisma',
  'migrations',
  '202612060003_add_outbound_webhooks_and_overdue_discovery',
  'migration.sql',
);
const PRISMA_SCHEMA_PATH = path.join(ROOT_DIR, 'prisma', 'schema.prisma');
const OWNERSHIP_SCRIPT_PATH = path.join(
  ROOT_DIR,
  'infra',
  'docker',
  'postgres',
  '02-apply-definer-ownership.sql',
);

describe('Migration 0005 — Webhook Delivery Invariants, FK Cascade & Security Audit', () => {
  describe('1. Static migration, Prisma schema, and definer-ownership consistency', () => {
    const migrationSql = fs.readFileSync(MIGRATION_0005_PATH, 'utf8');
    const prismaSchema = fs.readFileSync(PRISMA_SCHEMA_PATH, 'utf8');
    const ownershipSql = fs.readFileSync(OWNERSHIP_SCRIPT_PATH, 'utf8');

    it('enforces complete DELIVERED immutability and bi-directional manual replay accounting in trigger', () => {
      expect(migrationSql).toContain("IF OLD.status = 'DELIVERED' THEN");
      expect(migrationSql).toContain(
        "RAISE EXCEPTION 'Cannot mutate terminal DELIVERED webhook_delivery'",
      );
      expect(migrationSql).toContain(
        "IF (OLD.status IN ('FAILED', 'DEAD_LETTER') AND NEW.status = 'PENDING')",
      );
      expect(migrationSql).toContain('OR NEW.replay_count > OLD.replay_count THEN');
      expect(migrationSql).toContain('OR NEW.replay_count <> OLD.replay_count + 1');
      expect(migrationSql).toContain('OR NEW.attempts <> OLD.attempts');
      expect(migrationSql).toContain('OR NEW.last_replayed_at IS NULL THEN');
    });

    it('uses ON DELETE NO ACTION on webhook_deliveries_org_endpoint_fkey and ON DELETE CASCADE on org FKs', () => {
      expect(migrationSql).toMatch(
        /ADD CONSTRAINT "webhook_deliveries_org_endpoint_fkey"[\s\S]*?ON DELETE NO ACTION ON UPDATE CASCADE;/,
      );
      expect(migrationSql).not.toContain('ON DELETE RESTRICT');
      expect(migrationSql).toMatch(
        /ADD CONSTRAINT "webhook_endpoints_organization_id_fkey"[\s\S]*?ON DELETE CASCADE ON UPDATE CASCADE;/,
      );
      expect(migrationSql).toMatch(
        /ADD CONSTRAINT "webhook_deliveries_organization_id_fkey"[\s\S]*?ON DELETE CASCADE ON UPDATE CASCADE;/,
      );
      expect(prismaSchema).toContain(
        'endpoint     WebhookEndpoint @relation(fields: [organizationId, webhookEndpointId], references: [organizationId, id], onDelete: NoAction)',
      );
    });

    it('enforces FORCE RLS, least-privilege grants, and all 8 SECURITY DEFINER functions', () => {
      expect(migrationSql).toContain(
        'ALTER TABLE public.webhook_endpoints FORCE ROW LEVEL SECURITY;',
      );
      expect(migrationSql).toContain(
        'ALTER TABLE public.webhook_deliveries FORCE ROW LEVEL SECURITY;',
      );
      expect(migrationSql).toContain(
        'REVOKE DELETE ON public.webhook_endpoints FROM worksphere_app;',
      );
      expect(migrationSql).toContain(
        'REVOKE UPDATE, DELETE ON public.webhook_deliveries FROM worksphere_app;',
      );
      expect(migrationSql).toContain(
        'GRANT UPDATE (status, attempts, replay_count, http_status, last_error, delivered_at, last_replayed_at, updated_at)',
      );
      expect(migrationSql).toContain(
        'CREATE OR REPLACE FUNCTION private.tasks_list_overdue_org_ids(',
      );
      expect(migrationSql).toContain('SET search_path = pg_catalog');

      expect(ownershipSql).toContain(
        'GRANT SELECT (organization_id, status, due_date) ON TABLE public.tasks',
      );
      expect(ownershipSql).toContain(
        'ALTER FUNCTION private.tasks_list_overdue_org_ids(INT) OWNER TO worksphere_auth_definer;',
      );
      expect(ownershipSql).toContain(
        'GRANT EXECUTE ON FUNCTION private.tasks_list_overdue_org_ids(INT) TO worksphere_app;',
      );
      expect(ownershipSql).toContain("'tasks_list_overdue_org_ids'");
    });
  });

  describe('2. Live PostgreSQL trigger, replay accounting, and FK cascade enforcement', () => {
    let appPool: Pool;
    let bootstrapPool: Pool;

    beforeAll(() => {
      const appUrl = validateLocalDbUrl('DATABASE_URL', 'worksphere_app');
      const bootstrapUser = process.env.POSTGRES_BOOTSTRAP_USER || 'worksphere_bootstrap';
      const bootstrapPassword = process.env.POSTGRES_BOOTSTRAP_PASSWORD;
      if (!bootstrapPassword) {
        throw new Error('REFUSED: POSTGRES_BOOTSTRAP_PASSWORD must be set in local .env.');
      }
      appPool = new Pool({ connectionString: appUrl, max: 4 });
      bootstrapPool = new Pool({
        host: '127.0.0.1',
        port: 5432,
        database: process.env.POSTGRES_DB || 'worksphere',
        user: bootstrapUser,
        password: bootstrapPassword,
        max: 2,
      });
    });

    afterAll(async () => {
      await Promise.all([appPool.end(), bootstrapPool.end()]);
    });

    async function withAppTx<T>(orgId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [orgId]);
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    async function createEndpointAndDelivery(
      client: PoolClient,
      orgId: string,
      suffix: string,
    ): Promise<{ endpointId: string; deliveryId: string }> {
      const epRes = await client.query<{ id: string }>(
        `INSERT INTO public.webhook_endpoints (
           organization_id, name, url, subscribed_events,
           secret_ciphertext, secret_key_version, secret_prefix, updated_at
         )
         VALUES ($1, $2, 'https://hooks.example.test/webhook', ARRAY['task.created'],
                 'v1:1:00112233445566778899aabb:00112233445566778899aabbccddeeff:aabb', 1, 'whsec_test', now())
         RETURNING id`,
        [orgId, `Migration 0005 Test Endpoint ${suffix}`],
      );
      const endpointId = epRes.rows[0].id;
      const eventId = `evt-${suffix}-${crypto.randomUUID()}`;
      const delRes = await client.query<{ id: string }>(
        `INSERT INTO public.webhook_deliveries (
           organization_id, webhook_endpoint_id, event_id, event_type,
           idempotency_key, payload, status, attempts, replay_count, updated_at
         )
         VALUES ($1, $2, $3, 'task.created', $4, '{"ok":true}'::jsonb, 'PENDING', 0, 0, now())
         RETURNING id`,
        [orgId, endpointId, eventId, `idem-${suffix}-${crypto.randomUUID()}`],
      );
      return { endpointId, deliveryId: delRes.rows[0].id };
    }

    it('rejects direct SQL attempts to bypass manual replay accounting', async () => {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [
          SEED_IDS.orgs.alpha,
        ]);
        const { deliveryId } = await createEndpointAndDelivery(
          client,
          SEED_IDS.orgs.alpha,
          'bypass',
        );

        // Move to FAILED (valid automatic attempt 1)
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'FAILED', attempts = 1, last_error = 'timeout', updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // 1. FAILED -> PENDING without incrementing replay_count
        await client.query('SAVEPOINT sp_bypass_1');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'PENDING', last_replayed_at = now(), updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Invalid webhook_deliveries manual replay mutation/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_1');

        // 2. FAILED -> PENDING with replay_count = +2
        await client.query('SAVEPOINT sp_bypass_2');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'PENDING', replay_count = 2, last_replayed_at = now(), updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Invalid webhook_deliveries manual replay mutation/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_2');

        // 3. FAILED -> PENDING altering automatic attempts simultaneously
        await client.query('SAVEPOINT sp_bypass_3');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'PENDING', replay_count = 1, attempts = 2, last_replayed_at = now(), updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Invalid webhook_deliveries manual replay mutation/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_3');

        // 4. FAILED -> PENDING with NULL last_replayed_at
        await client.query('SAVEPOINT sp_bypass_4');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'PENDING', replay_count = 1, last_replayed_at = NULL, updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Invalid webhook_deliveries manual replay mutation/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_4');

        // 5. Incrementing replay_count during FAILED -> FAILED (outside manual replay)
        await client.query('SAVEPOINT sp_bypass_5');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET replay_count = 1, updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Invalid webhook_deliveries manual replay mutation/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_5');

        // 6. DEAD_LETTER -> PENDING without incrementing replay_count
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'DEAD_LETTER', attempts = 2, updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );
        await client.query('SAVEPOINT sp_bypass_6');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'PENDING', last_replayed_at = now(), updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Invalid webhook_deliveries manual replay mutation/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_6');

        // 7. Decreasing attempts or replay_count
        await client.query('SAVEPOINT sp_bypass_7');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries SET attempts = 1, updated_at = now() WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/attempts cannot decrease/);
        await client.query('ROLLBACK TO SAVEPOINT sp_bypass_7');

        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });

    it('rejects any mutation on terminal DELIVERED rows (status change or same-status)', async () => {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [
          SEED_IDS.orgs.alpha,
        ]);
        const { deliveryId } = await createEndpointAndDelivery(
          client,
          SEED_IDS.orgs.alpha,
          'delivered',
        );

        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'DELIVERED', attempts = 1, http_status = 200, delivered_at = now(), updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // Same-status mutation on DELIVERED must be rejected
        await client.query('SAVEPOINT sp_del_1');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET last_error = 'tampered', updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Cannot mutate terminal DELIVERED webhook_delivery/);
        await client.query('ROLLBACK TO SAVEPOINT sp_del_1');

        // Status transition out of DELIVERED must be rejected
        await client.query('SAVEPOINT sp_del_2');
        await expect(
          client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'PENDING', replay_count = 1, last_replayed_at = now(), updated_at = now()
             WHERE id = $1`,
            [deliveryId],
          ),
        ).rejects.toThrow(/Cannot mutate terminal DELIVERED webhook_delivery/);
        await client.query('ROLLBACK TO SAVEPOINT sp_del_2');

        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });

    it('permits valid manual replay from FAILED and DEAD_LETTER and preserves automatic retry path', async () => {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [
          SEED_IDS.orgs.alpha,
        ]);
        const { deliveryId } = await createEndpointAndDelivery(
          client,
          SEED_IDS.orgs.alpha,
          'lifecycle',
        );

        // Automatic attempt 1: PENDING -> FAILED (replay_count stays 0)
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'FAILED', attempts = 1, http_status = 502, last_error = 'bad gateway', updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // Automatic retry 2: FAILED -> FAILED (replay_count stays 0)
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'FAILED', attempts = 2, http_status = 503, last_error = 'unavailable', updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // Valid manual replay #1 from FAILED -> PENDING
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'PENDING', replay_count = replay_count + 1, last_replayed_at = now(), updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // Exhausted attempt -> DEAD_LETTER (replay_count stays 1)
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'DEAD_LETTER', attempts = 3, http_status = 500, last_error = 'boom', updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // Valid manual replay #2 from DEAD_LETTER -> PENDING
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'PENDING', replay_count = replay_count + 1, last_replayed_at = now(), updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        // Final delivery succeeds: PENDING -> DELIVERED
        await client.query(
          `UPDATE public.webhook_deliveries
           SET status = 'DELIVERED', attempts = 4, http_status = 200, delivered_at = now(), updated_at = now()
           WHERE id = $1`,
          [deliveryId],
        );

        const row = await client.query<{
          status: string;
          attempts: number;
          replay_count: number;
          last_replayed_at: Date | null;
          delivered_at: Date | null;
        }>(
          `SELECT status, attempts, replay_count, last_replayed_at, delivered_at
           FROM public.webhook_deliveries WHERE id = $1`,
          [deliveryId],
        );
        expect(row.rows[0].status).toBe('DELIVERED');
        expect(row.rows[0].attempts).toBe(4);
        expect(row.rows[0].replay_count).toBe(2);
        expect(row.rows[0].last_replayed_at).not.toBeNull();
        expect(row.rows[0].delivered_at).not.toBeNull();

        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });

    it('blocks individual endpoint deletion when deliveries exist and cascades cleanly on organization deletion', async () => {
      const tempOrgId = crypto.randomUUID();
      const tempSlug = `wh-cascade-${tempOrgId.slice(0, 8)}`;

      // Create an isolated temporary organization via bootstrapPool (BYPASSRLS superuser)
      await bootstrapPool.query(
        `INSERT INTO public.organizations (id, name, slug, updated_at)
         VALUES ($1, 'Webhook Cascade Test Org', $2, now())`,
        [tempOrgId, tempSlug],
      );

      let endpointId = '';
      let deliveryId = '';
      try {
        const created = await withAppTx(tempOrgId, (c) =>
          createEndpointAndDelivery(c, tempOrgId, 'cascade'),
        );
        endpointId = created.endpointId;
        deliveryId = created.deliveryId;

        // 1. worksphere_app cannot DELETE webhook_endpoints at all (REVOKE DELETE)
        await expect(
          withAppTx(tempOrgId, (c) =>
            c.query(`DELETE FROM public.webhook_endpoints WHERE id = $1`, [endpointId]),
          ),
        ).rejects.toThrow(/permission denied/);

        // 2. Even a privileged superuser cannot DELETE an individual endpoint while deliveries exist (ON DELETE NO ACTION)
        await expect(
          bootstrapPool.query(`DELETE FROM public.webhook_endpoints WHERE id = $1`, [endpointId]),
        ).rejects.toThrow(/foreign key constraint/);

        // 3. Privileged organization deletion cascades cleanly through both webhook_endpoints and webhook_deliveries
        const delOrgRes = await bootstrapPool.query(
          `DELETE FROM public.organizations WHERE id = $1`,
          [tempOrgId],
        );
        expect(delOrgRes.rowCount).toBe(1);

        const epCheck = await bootstrapPool.query(
          `SELECT id FROM public.webhook_endpoints WHERE id = $1`,
          [endpointId],
        );
        const delCheck = await bootstrapPool.query(
          `SELECT id FROM public.webhook_deliveries WHERE id = $1`,
          [deliveryId],
        );
        expect(epCheck.rowCount).toBe(0);
        expect(delCheck.rowCount).toBe(0);
      } finally {
        // Safety cleanup in case an assertion failed before org deletion
        await bootstrapPool.query(`DELETE FROM public.organizations WHERE id = $1`, [tempOrgId]);
      }
    });
  });
});
