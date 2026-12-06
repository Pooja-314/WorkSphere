import path from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    alphaAuditor: '10000000-0000-4000-8000-000000000014',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
} as const;

describe('Phase 4B — Live PostgreSQL Notifications API Integration Suite', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;
  const cleanupNotificationIds: string[] = [];

  function tokenFor(userId: string): string {
    return signAccessToken({ userId, isPlatformAdmin: false }, env.JWT_ACCESS_SECRET, '15m').token;
  }

  async function seedNotification(
    organizationId: string,
    userId: string,
    title: string,
  ): Promise<string> {
    return dbPools.appDb.withTenantTx({ organizationId, userId }, async (client) => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO public.notifications (organization_id, user_id, type, title, body, metadata)
         VALUES ($1, $2, 'TASK_ASSIGNED', $3, 'Notification body', $4::jsonb)
         RETURNING id`,
        [organizationId, userId, title, JSON.stringify({ source: 'test-4b' })],
      );
      const id = res.rows[0]!.id;
      cleanupNotificationIds.push(id);
      return id;
    });
  }

  beforeAll(() => {
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error('REFUSED: Phase 4B API tests only target local 127.0.0.1:5432/worksphere');
      }
    }
    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger });
  });

  afterAll(async () => {
    await dbPools.appDb
      .withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          for (const id of cleanupNotificationIds) {
            await client.query(`DELETE FROM public.notifications WHERE id = $1`, [id]);
          }
        },
      )
      .catch(() => undefined);
    await dbPools.closeAll();
  });

  it('supports paginated listing, unread counts, single read, bulk read-all, and dismissal with strict user & org isolation', async () => {
    const memberTok = tokenFor(IDS.users.alphaMember);
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);
    const betaOwnerTok = tokenFor(IDS.users.betaOwner);

    const n1 = await seedNotification(IDS.orgs.alpha, IDS.users.alphaMember, 'Notif 1');
    const n2 = await seedNotification(IDS.orgs.alpha, IDS.users.alphaMember, 'Notif 2');
    const n3 = await seedNotification(IDS.orgs.alpha, IDS.users.alphaMember, 'Notif 3');
    const auditorNotif = await seedNotification(
      IDS.orgs.alpha,
      IDS.users.alphaAuditor,
      'Auditor Notif',
    );

    // List unread notifications & verify unreadCount
    const listRes = await request(app)
      .get(
        `/api/v1/organizations/${IDS.orgs.alpha}/notifications?unreadOnly=true&limit=10&offset=0`,
      )
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);

    const returnedIds = listRes.body.notifications.map((n: { id: string }) => n.id);
    expect(returnedIds).toEqual(expect.arrayContaining([n1, n2, n3]));
    expect(returnedIds).not.toContain(auditorNotif);
    expect(listRes.body.unreadCount).toBeGreaterThanOrEqual(3);

    // Unread-count endpoint
    const countBefore = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/unread-count`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    expect(countBefore.body.unreadCount).toBe(listRes.body.unreadCount);

    // Get single notification details
    const detailRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    expect(detailRes.body.notification.id).toBe(n1);
    expect(detailRes.body.notification.readAt).toBeNull();

    // Same-org OTHER user (even OWNER) cannot view, mark read, or delete Member's notification
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .expect(404);
    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}/read`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .expect(404);
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .expect(404);

    // Cross-organization user rejected with 403
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}`)
      .set('Authorization', `Bearer ${betaOwnerTok}`)
      .expect(403);

    // Mark n1 as read
    const readRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}/read`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    expect(readRes.body.notification.readAt).toBeTruthy();

    // Bulk mark remaining unread as read
    const readAllRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/read-all`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    expect(readAllRes.body.updatedCount).toBeGreaterThanOrEqual(2);

    const countAfter = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/unread-count`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    expect(countAfter.body.unreadCount).toBe(0);

    // Dismiss/delete n1
    await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(200);
    await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${n1}`)
      .set('Authorization', `Bearer ${memberTok}`)
      .expect(404);

    // AUDITOR can manage their own notifications
    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/notifications/${auditorNotif}/read`)
      .set('Authorization', `Bearer ${auditorTok}`)
      .expect(200);
  });
});
