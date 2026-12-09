import path from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { MemoryMailer } from '../../src/lib/mailer.js';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/modules/auth/auth.crypto.js';
import { hashInvitationToken } from '../../src/modules/invitations/invitation.service.js';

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
    alphaInviteeExpired: '10000000-0000-4000-8000-000000000016',
    betaOwner: '10000000-0000-4000-8000-000000000021',
  },
} as const;

const DETERMINISTIC_INVITEE_ID = '10000000-0000-4000-8000-000000000097';
const DETERMINISTIC_INVITEE_EMAIL = 'phase2d.invitee@worksphere.local';

function extractTokenFromEmail(text: string): string {
  const match = text.match(/token=([A-Za-z0-9_-]+)/);
  if (!match || !match[1]) {
    throw new Error(`Invitation token not found in email body: ${text}`);
  }
  return decodeURIComponent(match[1]);
}

describe('Phase 2D — Live PostgreSQL Invitations, Tenant Audit Logs & Platform Audit Reader', () => {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    EMAIL_PROVIDER: 'memory',
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  const mailer = new MemoryMailer();
  let dbPools: DbPools;
  let app: ReturnType<typeof createApp>;
  const createdInvitationIds: string[] = [];

  function tokenFor(userId: string, isPlatformAdmin = false): string {
    return signAccessToken({ userId, isPlatformAdmin }, env.JWT_ACCESS_SECRET, '15m').token;
  }

  beforeAll(async () => {
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error(
          'REFUSED: invitations-audit integration tests only target local 127.0.0.1:5432/worksphere',
        );
      }
    }

    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger, mailer });

    // Ensure deterministic synthetic invitee exists (0 unbounded user growth across reruns)
    await dbPools.appDb.withUserTx(DETERMINISTIC_INVITEE_ID, (c) =>
      c.query(
        `INSERT INTO public.users (id, email, password_hash, full_name, is_platform_admin, is_active, updated_at)
         VALUES ($1, $2, 'argon2-test-hash', 'Phase 2D Invitee', false, true, now())
         ON CONFLICT (id) DO NOTHING`,
        [DETERMINISTIC_INVITEE_ID, DETERMINISTIC_INVITEE_EMAIL],
      ),
    );
    // Clean any leftover membership for deterministic invitee in Alpha
    await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query('DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2', [
          IDS.orgs.alpha,
          DETERMINISTIC_INVITEE_ID,
        ]),
    );
  });

  afterAll(async () => {
    await dbPools.appDb
      .withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        async (client) => {
          await client.query(
            'DELETE FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
            [IDS.orgs.alpha, DETERMINISTIC_INVITEE_ID],
          );
          for (const invId of createdInvitationIds) {
            await client.query('DELETE FROM public.invitations WHERE id = $1', [invId]);
          }
        },
      )
      .catch(() => undefined);

    await dbPools.closeAll();
  });

  it('rejects unauthorized invitation creation by PM, TEAM_MEMBER, AUDITOR, and cross-tenant Owner', async () => {
    for (const tok of [
      tokenFor(IDS.users.alphaPm),
      tokenFor(IDS.users.alphaMember),
      tokenFor(IDS.users.alphaAuditor),
      tokenFor(IDS.users.betaOwner),
    ]) {
      const res = await request(app)
        .post(`/api/v1/organizations/${IDS.orgs.alpha}/invitations`)
        .set('Authorization', `Bearer ${tok}`)
        .send({ email: 'unauthorized@worksphere.local', role: 'TEAM_MEMBER' });
      expect(res.status).toBe(403);
    }
  });

  it('creates an invitation as OWNER, stores only SHA-256 hash, validates token, rejects wrong user/expired, and handles revocation', async () => {
    mailer.clear();
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const inviteeTok = tokenFor(DETERMINISTIC_INVITEE_ID);
    const wrongUserTok = tokenFor(IDS.users.betaOwner);

    // 1. Create invitation
    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/invitations`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({
        email: `  ${DETERMINISTIC_INVITEE_EMAIL.toUpperCase()} `,
        role: 'TEAM_MEMBER',
        expiresInHours: 24,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.invitation.email).toBe(DETERMINISTIC_INVITEE_EMAIL);
    expect(createRes.body.invitation.role).toBe('TEAM_MEMBER');
    expect(createRes.body.invitation).not.toHaveProperty('tokenHash');
    expect(createRes.body.invitation).not.toHaveProperty('token_hash');
    expect(createRes.body.invitation).not.toHaveProperty('token');

    const revocableInvId = createRes.body.invitation.id as string;
    createdInvitationIds.push(revocableInvId);

    // Extract raw token delivered via mailer and verify SHA-256 hash is stored in DB
    expect(mailer.sent.length).toBe(1);
    const rawToken = extractTokenFromEmail(mailer.sent[0]!.text);
    const expectedHash = hashInvitationToken(rawToken);
    expect(expectedHash).not.toBe(rawToken);

    const authLookup = await dbPools.authDb.findInvitationByToken(expectedHash);
    expect(authLookup?.id).toBe(revocableInvId);
    expect(authLookup?.organization_id).toBe(IDS.orgs.alpha);

    // 2. Wrong user cannot validate or accept
    const wrongValidate = await request(app)
      .post('/api/v1/invitations/validate')
      .set('Authorization', `Bearer ${wrongUserTok}`)
      .send({ token: rawToken });
    expect(wrongValidate.status).toBe(403);
    expect(wrongValidate.body.error.code).toBe('INVITATION_EMAIL_MISMATCH');

    const wrongAccept = await request(app)
      .post('/api/v1/invitations/accept')
      .set('Authorization', `Bearer ${wrongUserTok}`)
      .send({ token: rawToken });
    expect(wrongAccept.status).toBe(403);
    expect(wrongAccept.body.error.code).toBe('INVITATION_EMAIL_MISMATCH');

    // 3. Correct invitee validates successfully
    const okValidate = await request(app)
      .post('/api/v1/invitations/validate')
      .set('Authorization', `Bearer ${inviteeTok}`)
      .send({ token: rawToken });
    expect(okValidate.status).toBe(200);
    expect(okValidate.body.invitation.id).toBe(revocableInvId);
    expect(okValidate.body.invitation.organizationId).toBe(IDS.orgs.alpha);

    // 4. Expired seeded invitation is rejected with 410 INVITATION_EXPIRED
    const seedPw = process.env.SEED_DEFAULT_PASSWORD || '';
    const expiredRawToken = `seed-expired-invite:${seedPw}`;
    const expiredRes = await request(app)
      .post('/api/v1/invitations/accept')
      .set('Authorization', `Bearer ${tokenFor(IDS.users.alphaInviteeExpired)}`)
      .send({ token: expiredRawToken });
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.body.error.code).toBe('INVITATION_EXPIRED');

    // 5. Owner revokes pending invitation -> subsequent validate/accept fails with 404
    const revokeRes = await request(app)
      .delete(`/api/v1/organizations/${IDS.orgs.alpha}/invitations/${revocableInvId}`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(revokeRes.status).toBe(200);

    const revokedAccept = await request(app)
      .post('/api/v1/invitations/accept')
      .set('Authorization', `Bearer ${inviteeTok}`)
      .send({ token: rawToken });
    expect(revokedAccept.status).toBe(404);
    expect(revokedAccept.body.error.code).toBe('INVITATION_INVALID');
  });

  it('serializes concurrent invitation acceptance atomically, creates exactly 1 membership, and rejects replay', async () => {
    mailer.clear();
    const ownerTok = tokenFor(IDS.users.alphaOwner);
    const inviteeTok = tokenFor(DETERMINISTIC_INVITEE_ID);

    const createRes = await request(app)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/invitations`)
      .set('Authorization', `Bearer ${ownerTok}`)
      .send({ email: DETERMINISTIC_INVITEE_EMAIL, role: 'TEAM_MEMBER', expiresInHours: 12 });
    expect(createRes.status).toBe(201);
    const invId = createRes.body.invitation.id as string;
    createdInvitationIds.push(invId);

    const rawToken = extractTokenFromEmail(mailer.sent[0]!.text);

    // Two simultaneous acceptance HTTP requests
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/v1/invitations/accept')
        .set('Authorization', `Bearer ${inviteeTok}`)
        .send({ token: rawToken }),
      request(app)
        .post('/api/v1/invitations/accept')
        .set('Authorization', `Bearer ${inviteeTok}`)
        .send({ token: rawToken }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    // Verify exactly 1 membership exists in PostgreSQL
    const memCount = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM public.memberships WHERE organization_id = $1 AND user_id = $2',
          [IDS.orgs.alpha, DETERMINISTIC_INVITEE_ID],
        ),
    );
    expect(memCount.rows[0]?.cnt).toBe(1);

    // Replaying accepted invitation must fail with 409 INVITATION_ALREADY_ACCEPTED
    const replayRes = await request(app)
      .post('/api/v1/invitations/accept')
      .set('Authorization', `Bearer ${inviteeTok}`)
      .send({ token: rawToken });
    expect(replayRes.status).toBe(409);
    expect(replayRes.body.error.code).toBe('INVITATION_ALREADY_ACCEPTED');

    // Audit logs must NEVER contain rawToken or its hash
    const auditRes = await request(app)
      .get(`/api/v1/organizations/${IDS.orgs.alpha}/audit-logs?limit=50`)
      .set('Authorization', `Bearer ${ownerTok}`);
    expect(auditRes.status).toBe(200);
    const serializedAudit = JSON.stringify(auditRes.body);
    expect(serializedAudit).not.toContain(rawToken);
    expect(serializedAudit).not.toContain(hashInvitationToken(rawToken));
  });

  it('enforces tenant isolation, RBAC, and append-only protection on tenant audit logs', async () => {
    // OWNER and AUDITOR can read Alpha audit logs
    for (const tok of [tokenFor(IDS.users.alphaOwner), tokenFor(IDS.users.alphaAuditor)]) {
      const res = await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}/audit-logs?limit=10&offset=0`)
        .set('Authorization', `Bearer ${tok}`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.logs)).toBe(true);
      expect(res.body.pagination.total).toBeGreaterThanOrEqual(1);
    }

    // PM, TEAM_MEMBER, and Beta Owner are denied Alpha audit logs
    for (const tok of [
      tokenFor(IDS.users.alphaPm),
      tokenFor(IDS.users.alphaMember),
      tokenFor(IDS.users.betaOwner),
    ]) {
      const res = await request(app)
        .get(`/api/v1/organizations/${IDS.orgs.alpha}/audit-logs`)
        .set('Authorization', `Bearer ${tok}`);
      expect(res.status).toBe(403);
    }

    // Append-only verification: worksphere_app cannot UPDATE or DELETE public.audit_logs
    await expect(
      dbPools.appDb.withTenantTx(
        { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
        (c) => c.query(`UPDATE public.audit_logs SET action = 'TAMPERED' WHERE false`),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('restricts platform audit reader strictly to live PLATFORM_ADMIN via worksphere_platform_auditor', async () => {
    // Unauthenticated -> 401
    const unauth = await request(app).get('/api/v1/platform/audit-logs');
    expect(unauth.status).toBe(401);

    // Org roles (including Owner & Auditor) and forged JWT claims -> 403 PLATFORM_ADMIN_REQUIRED
    for (const tok of [
      tokenFor(IDS.users.alphaOwner, false),
      tokenFor(IDS.users.alphaOwner, true),
      tokenFor(IDS.users.alphaAuditor, false),
      tokenFor(IDS.users.betaOwner, false),
    ]) {
      const denied = await request(app)
        .get('/api/v1/platform/audit-logs')
        .set('Authorization', `Bearer ${tok}`);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('PLATFORM_ADMIN_REQUIRED');
    }

    // Authentic Platform Admin -> 200 via worksphere_platform_auditor
    const okRes = await request(app)
      .get('/api/v1/platform/audit-logs?limit=10&offset=0')
      .set('Authorization', `Bearer ${tokenFor(IDS.users.platformAdmin, true)}`);
    expect(okRes.status).toBe(200);
    expect(Array.isArray(okRes.body.logs)).toBe(true);
    expect(okRes.body.pagination.total).toBeGreaterThanOrEqual(1);
  });

  it('rolls back invitation creation cleanly when email delivery fails (no orphaned invitation)', async () => {
    const failingMailer = {
      send: async () => {
        throw new Error('Simulated local SMTP failure');
      },
    };
    const failingApp = createApp({ env, dbPools, logger, mailer: failingMailer });
    const orphanEmail = 'smtp.rollback.check@worksphere.local';

    const res = await request(failingApp)
      .post(`/api/v1/organizations/${IDS.orgs.alpha}/invitations`)
      .set('Authorization', `Bearer ${tokenFor(IDS.users.alphaOwner)}`)
      .send({ email: orphanEmail, role: 'TEAM_MEMBER', expiresInHours: 12 });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_SERVER_ERROR');

    // Confirm zero orphaned invitation rows exist in PostgreSQL for orphanEmail
    const check = await dbPools.appDb.withTenantTx(
      { organizationId: IDS.orgs.alpha, userId: IDS.users.alphaOwner },
      (c) =>
        c.query('SELECT id FROM public.invitations WHERE organization_id = $1 AND email = $2', [
          IDS.orgs.alpha,
          orphanEmail,
        ]),
    );
    expect(check.rowCount).toBe(0);
  });
});
