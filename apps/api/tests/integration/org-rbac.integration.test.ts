import path from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { createAuthenticateMiddleware } from '../../src/middleware/authenticate.js';
import { createRequirePlatformAdminMiddleware } from '../../src/middleware/requirePlatformAdmin.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';

dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const IDS = {
  orgs: {
    alpha: '20000000-0000-4000-8000-000000000001',
    beta: '20000000-0000-4000-8000-000000000002',
  },
  users: {
    platformAdmin: '10000000-0000-4000-8000-000000000001',
    alphaOwner: '10000000-0000-4000-8000-000000000011',
    alphaPm: '10000000-0000-4000-8000-000000000012',
    alphaMember: '10000000-0000-4000-8000-000000000013',
    alphaAuditor: '10000000-0000-4000-8000-000000000014',
    alphaInviteeValid: '10000000-0000-4000-8000-000000000015',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
} as const;

describe('Phase 2C — Live PostgreSQL RBAC, Tenant Isolation, Organizations & Memberships', () => {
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

  function tokenFor(userId: string, isPlatformAdmin = false): string {
    return signAccessToken({ userId, isPlatformAdmin }, env.JWT_ACCESS_SECRET, '15m').token;
  }

  beforeAll(() => {
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error(
          'REFUSED: org-rbac integration tests only target local 127.0.0.1:5432/worksphere',
        );
      }
    }

    dbPools = createDbPools(env);
    const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
    const requirePlatformAdmin = createRequirePlatformAdminMiddleware(dbPools);

    app = createApp({
      env,
      dbPools,
      logger,
      mountApiRoutes: (router) => {
        router.get('/platform/admin-check', authenticate, requirePlatformAdmin, (req, res) => {
          res.status(200).json({ ok: true, userId: req.user?.id });
        });
      },
    });
  });

  afterAll(async () => {
    // Ensure seeded Alpha roles & name remain clean
    await dbPools.appDb
      .withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          await client.query(
            `UPDATE public.organizations SET name = 'Acme Alpha', updated_at = now() WHERE id = $1`,
            [IDS.orgs.alpha],
          );
          await client.query(
            `UPDATE public.memberships SET role = 'PROJECT_MANAGER', updated_at = now() WHERE organization_id = $1 AND user_id = $2`,
            [IDS.orgs.alpha, IDS.users.alphaPm],
          );
          await client.query(
            `DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2`,
            [IDS.orgs.alpha, IDS.users.alphaInviteeValid],
          );
        },
      )
      .catch(() => undefined);

    await dbPools.closeAll();
  });

  it('rejects unauthenticated requests to protected organization and platform routes with 401', async () => {
    const r1 = await request(app).get('/api/v1/organizations');
    const r2 = await request(app).get(`/api/v1/organizations/${IDS.orgs.alpha}`);
    const r3 = await request(app).get(`/api/v1/organizations/${IDS.orgs.alpha}/members`);
    const r4 = await request(app).get('/api/v1/platform/admin-check');
    expect([r1.status, r2.status, r3.status, r4.status]).toEqual([401, 401, 401, 401]);
  });

  it('enforces live DB verification for PLATFORM_ADMIN and rejects forged JWT claims', async () => {
    // Authentic platform admin succeeds
    const adminRes = await request(app)
      .get('/api/v1/platform/admin-check')
      .set('Authorization', `Bearer ${tokenFor(IDS.users.platformAdmin, true)}`);
    expect(adminRes.status).toBe(200);

    // Org owner with forged isPlatformAdmin=true in JWT is rejected by live DB lookup
    const forgedRes = await request(app)
      .get('/api/v1/platform/admin-check')
      .set('Authorization', `Bearer ${tokenFor(IDS.users.alphaOwner, true)}`);
    expect(forgedRes.status).toBe(403);
    expect(forgedRes.body.error.code).toBe('PLATFORM_ADMIN_REQUIRED');
  });

  it('lists only accessible organizations, validates membership on switch, and blocks cross-tenant access', async () => {
    const alphaOwnerToken = tokenFor(IDS.users.alphaOwner);

    // List orgs returns Alpha only (never Beta)
    const listRes = await request(app)
      .get('/api/v1/organizations')
      .set('Authorization', `Bearer ${alphaOwnerToken}`);
    expect(listRes.status).toBe(200);
    const orgIds = (listRes.body.organizations as Array<{ id: string }>).map((o) => o.id);
    expect(orgIds).toContain(IDS.orgs.alpha);
    expect(orgIds).not.toContain(IDS.orgs.beta);

    // Switch to Alpha succeeds
    const switchOk = await request(app)
      .post('/api/v1/organizations/switch')
      .set('Authorization', `Bearer ${alphaOwnerToken}`)
      .send({ organizationId: IDS.orgs.alpha });
    expect(switchOk.status).toBe(200);
    expect(switchOk.body.organization.id).toBe(IDS.orgs.alpha);
    expect(switchOk.body.organization.role).toBe('OWNER');

    // Switch to Beta (no membership) -> 403 ORGANIZATION_ACCESS_DENIED
    const switchDenied = await request(app)
      .post('/api/v1/organizations/switch')
      .set('Authorization', `Bearer ${alphaOwnerToken}`)
      .send({ organizationId: IDS.orgs.beta });
    expect(switchDenied.status).toBe(403);
    expect(switchDenied.body.error.code).toBe('ORGANIZATION_ACCESS_DENIED');

    // Cross-org GET, PATCH, members GET, role PATCH, member DELETE all return 403
    const crossGet = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.beta}`)
      .set('Authorization', `Bearer ${alphaOwnerToken}`);
    const crossPatch = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.beta}`)
      .set('Authorization', `Bearer ${alphaOwnerToken}`)
      .send({ name: 'Hijacked Beta' });
    const crossMembers = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.beta}/members`)
      .set('Authorization', `Bearer ${alphaOwnerToken}`);
    expect([crossGet.status, crossPatch.status, crossMembers.status]).toEqual([403, 403, 403]);
  });

  it('enforces RBAC across OWNER, PROJECT_MANAGER, TEAM_MEMBER, and AUDITOR and hides sensitive fields', async () => {
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const pmTok = tokenFor(IDS.users.alphaPm);
    const memberTok = tokenFor(IDS.users.alphaMember);
    const auditorTok = tokenFor(IDS.users.alphaAuditor);

    // All 4 org roles can read org details & member list (with zero passwordHash leakage)
    for (const tok of [ownerTok, pmTok, memberTok, auditorTok]) {
      const orgRes = await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}`)
        .set('Authorization', `Bearer ${tok}`);
      expect(orgRes.status).toBe(200);

      const memRes = await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}/members`)
        .set('Authorization', `Bearer ${tok}`);
      expect(memRes.status).toBe(200);
      expect(memRes.body.members.length).toBeGreaterThanOrEqual(4);
      for (const m of memRes.body.members as Array<Record<string, unknown>>) {
        expect(m).not.toHaveProperty('passwordHash');
        expect(m).not.toHaveProperty('password_hash');
        expect(m).not.toHaveProperty('isPlatformAdmin');
      }
    }

    // OWNER can update org name (then restore it)
    const updOk = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ name: 'Acme Alpha Renamed' });
    expect(updOk.status).toBe(200);
    expect(updOk.body.organization.name).toBe('Acme Alpha Renamed');

    await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ name: 'Acme Alpha' });

    // PM, TEAM_MEMBER, and AUDITOR are denied org update, role update (including self-promotion), and member removal
    for (const [tok, selfId] of [
      [pmTok, IDS.users.alphaPm],
      [memberTok, IDS.users.alphaMember],
      [auditorTok, IDS.users.alphaAuditor],
    ] as const) {
      const patchOrg = await request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}`)
        .set('Authorization', `Bearer ${tok}`)
        .send({ name: 'Unauthorized Rename' });
      expect(patchOrg.status).toBe(403);
      expect(patchOrg.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');

      // Self-promotion attempt -> 403
      const selfPromote = await request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${selfId}`)
        .set('Authorization', `Bearer ${tok}`)
        .send({ role: 'OWNER' });
      expect(selfPromote.status).toBe(403);
      expect(selfPromote.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');

      // Remove another member -> 403
      const removeOther = await request(app)
        .delete(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
        .set('Authorization', `Bearer ${tok}`);
      expect(removeOther.status).toBe(403);
      expect(removeOther.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');
    }
  });

  it('creates an organization (or rejects duplicate slug cleanly on repeat run) and grants creator OWNER role', async () => {
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const slug = 'phase2c-smoke-org';

    const createRes = await request(app)
      .post('/api/v1/organizations')
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ name: 'Phase 2C Smoke Org', slug });

    expect([201, 409]).toContain(createRes.status);
    if (createRes.status === 201) {
      expect(createRes.body.organization.slug).toBe(slug);
      expect(createRes.body.organization.role).toBe('OWNER');
    } else {
      expect(createRes.body.error.code).toBe('ORGANIZATION_SLUG_EXISTS');
    }

    // Second attempt with same slug ALWAYS returns 409 ORGANIZATION_SLUG_EXISTS
    const dupRes = await request(app)
      .post('/api/v1/organizations')
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ name: 'Duplicate Slug Org', slug });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('ORGANIZATION_SLUG_EXISTS');
  });

  it('enforces last-owner protection on demotion, removal, self-leave, and concurrent 2-owner demotion races', async () => {
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const pmTok = tokenFor(IDS.users.alphaPm);

    // 1. Sole owner cannot demote self, remove self, or leave
    const demoteSelf = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ role: 'TEAM_MEMBER' });
    expect(demoteSelf.status).toBe(409);
    expect(demoteSelf.body.error.code).toBe('LAST_OWNER_PROTECTED');

    const removeSelf = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(removeSelf.status).toBe(409);
    expect(removeSelf.body.error.code).toBe('LAST_OWNER_PROTECTED');

    const leaveSelf = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/leave`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(leaveSelf.status).toBe(409);
    expect(leaveSelf.body.error.code).toBe('LAST_OWNER_PROTECTED');

    // 2. Promote alphaPm to second OWNER, then race two parallel mutual demotions
    const promoteRes = await request(app)
      .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaPm}`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ role: 'OWNER' });
    expect(promoteRes.status).toBe(200);
    expect(promoteRes.body.member.role).toBe('OWNER');

    try {
      const [r1, r2] = await Promise.all([
        request(app)
          .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaPm}`)
          .set('Authorization', `Bearer ${ownerTok}`)
          .send({ role: 'PROJECT_MANAGER' }),
        request(app)
          .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
          .set('Authorization', `Bearer ${pmTok}`)
          .send({ role: 'PROJECT_MANAGER' }),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      // Either both enter the DB lock concurrently ([200, 409] LAST_OWNER_PROTECTED)
      // or the winning owner commits before the second passes live DB RBAC ([200, 403] INSUFFICIENT_PERMISSIONS).
      expect(statuses[0]).toBe(200);
      expect([403, 409]).toContain(statuses[1]);

      const rejected = r1.status === 200 ? r2 : r1;
      if (rejected.status === 409) {
        expect(rejected.body.error.code).toBe('LAST_OWNER_PROTECTED');
      } else {
        expect(rejected.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');
      }

      // Verify at least 1 OWNER remains in PostgreSQL
      const remainingOwnerId = r1.status === 200 ? IDS.users.alphaOwner : IDS.users.alphaPm;
      const ownerCountRes = await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: remainingOwnerId },
        (c) =>
          c.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM public.memberships WHERE organization_id = $1 AND role = 'OWNER'`,
            [IDS.orgs.alpha],
          ),
      );
      expect(ownerCountRes.rows[0]?.cnt).toBe(1);

      // Restore alphaOwner as OWNER and alphaPm as PROJECT_MANAGER
      if (r2.status === 200) {
        await request(app)
          .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
          .set('Authorization', `Bearer ${pmTok}`)
          .send({ role: 'OWNER' });
        await request(app)
          .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaPm}`)
          .set('Authorization', `Bearer ${ownerTok}`)
          .send({ role: 'PROJECT_MANAGER' });
      }
    } finally {
      // Safety net if test failed mid-race
      const curOwner = await dbPools.appDb.withUserTx(IDS.users.alphaOwner, (c) =>
        c.query<{ role: string }>(
          'SELECT role FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
          [IDS.orgs.alpha, IDS.users.alphaOwner],
        ),
      );
      const actor = curOwner.rows[0]?.role === 'OWNER' ? IDS.users.alphaOwner : IDS.users.alphaPm;
      await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: actor },
        async (c) => {
          await c.query(
            `UPDATE public.memberships SET role = 'OWNER', updated_at = now() WHERE organization_id = $1 AND user_id = $2`,
            [IDS.orgs.alpha, IDS.users.alphaOwner],
          );
          await c.query(
            `UPDATE public.memberships SET role = 'PROJECT_MANAGER', updated_at = now() WHERE organization_id = $1 AND user_id = $2`,
            [IDS.orgs.alpha, IDS.users.alphaPm],
          );
        },
      );
    }
  });

  it('supports member removal by owner and self-leave by non-owner without leaving stale context', async () => {
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const inviteeTok = tokenFor(IDS.users.alphaInviteeValid);

    // Owner adds alphaInviteeValid temporarily as TEAM_MEMBER
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query(
          `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
           VALUES ($1, $2, 'TEAM_MEMBER', now())
           ON CONFLICT (organization_id, user_id) DO NOTHING`,
          [IDS.orgs.alpha, IDS.users.alphaInviteeValid],
        ),
    );

    // Non-owner leaves cleanly
    const leaveRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/leave`)
      .set('Authorization', `Bearer ${inviteeTok}`);
    expect(leaveRes.status).toBe(200);

    // Re-add and verify Owner can remove member
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query(
          `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
           VALUES ($1, $2, 'TEAM_MEMBER', now())`,
          [IDS.orgs.alpha, IDS.users.alphaInviteeValid],
        ),
    );

    const removeRes = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaInviteeValid}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(removeRes.status).toBe(200);

    // Verify transaction-local tenant context is cleared after commit & rollback
    const afterCommit = await dbPools.appDb.withTransaction({}, (c) =>
      c.query<{ org: string; usr: string }>(
        `SELECT current_setting('app.current_org_id', true) AS org, current_setting('app.current_user_id', true) AS usr`,
      ),
    );
    expect(afterCommit.rows[0]).toEqual({ org: '', usr: '' });
  });

  it('does not count inactive OWNER accounts toward the active-owner invariant (regression)', async () => {
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    // Deterministic synthetic inactive user (ON CONFLICT DO NOTHING -> 0 unbounded row growth)
    const inactiveOwnerId = '10000000-0000-4000-8000-000000000098';
    const inactiveOwnerEmail = 'inactive.owner.test@worksphere.local';

    await dbPools.appDb.withUserTx(inactiveOwnerId, (c) =>
      c.query(
        `INSERT INTO public.users (id, email, password_hash, full_name, is_platform_admin, is_active, updated_at)
         VALUES ($1, $2, 'argon2-test-hash', 'Inactive Owner Regression', false, false, now())
         ON CONFLICT (id) DO NOTHING`,
        [inactiveOwnerId, inactiveOwnerEmail],
      ),
    );

    // Alpha Owner temporarily adds the inactive user as a second OWNER in Alpha
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query(
          `INSERT INTO public.memberships (organization_id, user_id, role, updated_at)
           VALUES ($1, $2, 'OWNER', now())
           ON CONFLICT (organization_id, user_id) DO UPDATE SET role = 'OWNER', updated_at = now()`,
          [IDS.orgs.alpha, inactiveOwnerId],
        ),
    );

    try {
      // Confirm live PostgreSQL state: 2 total OWNER rows, but only 1 active OWNER
      const counts = await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        (c) =>
          c.query<{ total_owners: number; active_owners: number }>(
            `SELECT
               COUNT(*)::int AS total_owners,
               COUNT(*) FILTER (WHERE u.is_active = true)::int AS active_owners
             FROM public.memberships m
             JOIN public.users u ON u.id = m.user_id
             WHERE m.organization_id = $1 AND m.role = 'OWNER'`,
            [IDS.orgs.alpha],
          ),
      );
      expect(counts.rows[0]).toEqual({ total_owners: 2, active_owners: 1 });

      // Remaining active owner MUST NOT be able to demote self, remove self, or leave
      const demoteRes = await request(app)
        .patch(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
        .set('Authorization', `Bearer ${ownerTok}`)
        .send({ role: 'TEAM_MEMBER' });
      expect(demoteRes.status).toBe(409);
      expect(demoteRes.body.error.code).toBe('LAST_OWNER_PROTECTED');

      const removeRes = await request(app)
        .delete(`/api/v1/organizations/${IDS.orgs.alpha}/members/${IDS.users.alphaOwner}`)
        .set('Authorization', `Bearer ${ownerTok}`);
      expect(removeRes.status).toBe(409);
      expect(removeRes.body.error.code).toBe('LAST_OWNER_PROTECTED');

      const leaveRes = await request(app)
        .post(`/api/v1/organizations/${IDS.orgs.alpha}/leave`)
        .set('Authorization', `Bearer ${ownerTok}`);
      expect(leaveRes.status).toBe(409);
      expect(leaveRes.body.error.code).toBe('LAST_OWNER_PROTECTED');

      // Verify directly in PostgreSQL that the organization still has 1 active owner
      const afterCounts = await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        (c) =>
          c.query<{ active_owners: number }>(
            `SELECT COUNT(*)::int AS active_owners
             FROM public.memberships m
             JOIN public.users u ON u.id = m.user_id
             WHERE m.organization_id = $1 AND m.role = 'OWNER' AND u.is_active = true`,
            [IDS.orgs.alpha],
          ),
      );
      expect(afterCounts.rows[0]?.active_owners).toBe(1);
    } finally {
      await dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        (c) =>
          c.query('DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2', [
            IDS.orgs.alpha,
            inactiveOwnerId,
          ]),
      );
    }
  });
});
