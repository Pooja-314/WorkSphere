import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { parseEnv } from '../../src/config/env.js';
import { createDbPools, type DbPools } from '../../src/db/dbPools.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { createErrorHandler } from '../../src/middleware/errorHandler.js';
import { requestIdMiddleware } from '../../src/middleware/requestId.js';
import { createRequireTrustedOriginMiddleware } from '../../src/middleware/requireTrustedOrigin.js';
import { hashRefreshToken } from '../../src/modules/auth/auth.crypto.js';
import { REFRESH_COOKIE_NAME } from '../../src/modules/auth/auth.controller.js';

// Load root monorepo .env for local PostgreSQL verification
dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });

const ALPHA_OWNER_ID = '10000000-0000-4000-8000-000000000011';
const ALPHA_OWNER_EMAIL = 'owner.alpha@worksphere.local';
const BETA_OWNER_ID = '10000000-0000-4000-8000-000000000021';
const BETA_OWNER_EMAIL = 'owner.beta@worksphere.local';
const DETERMINISTIC_REG_EMAIL = 'phase2b.register.smoke@worksphere.local';

function extractCookieValue(setCookieHeaders: string[] | string | undefined, name: string): string {
  const headers = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const prefix = `${name}=`;
  const match = headers.find((h) => h.startsWith(prefix));
  if (!match) {
    throw new Error(`Cookie ${name} not found in Set-Cookie headers`);
  }
  const value = match.slice(prefix.length).split(';')[0];
  if (!value) {
    throw new Error(`Cookie ${name} was empty`);
  }
  return decodeURIComponent(value);
}

function getCookieHeader(setCookieHeaders: string[] | string | undefined, name: string): string {
  const headers = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const match = headers.find((h) => h.startsWith(`${name}=`));
  if (!match) {
    throw new Error(`Cookie ${name} header not found`);
  }
  return match;
}

describe('Phase 2B — Live PostgreSQL Authentication Integration Suite', () => {
  let dbPools: DbPools;
  const seedPassword = process.env.SEED_DEFAULT_PASSWORD || '';
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    // High rate limit for integration tests (separate test verifies rate limiter)
    RATE_LIMIT_MAX_REQUESTS: '500',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
  });
  const logger = createLogger('silent', 'test');
  let app: ReturnType<typeof createApp>;
  let registeredUserId: string | null = null;

  beforeAll(() => {
    if (!seedPassword || seedPassword.length < 12) {
      throw new Error('SEED_DEFAULT_PASSWORD is required in local .env for auth integration tests');
    }
    // Validate local target before creating pools
    for (const url of [env.DATABASE_URL, env.DATABASE_AUTH_URL, env.DATABASE_PLATFORM_AUDIT_URL]) {
      const parsed = new URL(url);
      if (
        (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
        (parsed.port || '5432') !== '5432' ||
        parsed.pathname !== '/worksphere'
      ) {
        throw new Error(
          `REFUSED: auth integration tests only target local 127.0.0.1:5432/worksphere`,
        );
      }
    }

    dbPools = createDbPools(env);
    app = createApp({ env, dbPools, logger });
  });

  afterAll(async () => {
    // Clean up refresh tokens created during tests (never touches seeded users/orgs)
    const userIds = [ALPHA_OWNER_ID, BETA_OWNER_ID];
    if (registeredUserId) {
      userIds.push(registeredUserId);
    }
    for (const uid of userIds) {
      await dbPools.appDb
        .withUserTx(uid, (c) =>
          c.query('DELETE FROM public.refresh_tokens WHERE user_id = $1', [uid]),
        )
        .catch(() => undefined);
    }
    await dbPools.closeAll();
  });

  it('registers a new synthetic user (or detects existing on repeat run), normalizes email, rejects duplicate email with 409, and never exposes secrets', async () => {
    const existing = await dbPools.authDb.findUserByEmail(DETERMINISTIC_REG_EMAIL);

    if (!existing) {
      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: `  ${DETERMINISTIC_REG_EMAIL.toUpperCase()}  `,
          password: 'Phase2B-Strong-Password!2026',
          fullName: 'Phase 2B Smoke User',
        });

      expect(regRes.status).toBe(201);
      expect(regRes.body.user.email).toBe(DETERMINISTIC_REG_EMAIL);
      expect(regRes.body.user.isPlatformAdmin).toBe(false);
      expect(regRes.body.user).not.toHaveProperty('passwordHash');
      expect(regRes.body.user).not.toHaveProperty('password_hash');
      expect(regRes.body).not.toHaveProperty('refreshToken');
      expect(typeof regRes.body.accessToken).toBe('string');
      registeredUserId = regRes.body.user.id as string;

      // Verify HttpOnly & SameSite=Lax cookie set
      const cookieHdr = getCookieHeader(regRes.headers['set-cookie'], REFRESH_COOKIE_NAME);
      expect(cookieHdr).toContain('HttpOnly');
      expect(cookieHdr).toContain('SameSite=Lax');
      expect(cookieHdr).toContain('Path=/api/v1/auth');
    } else {
      registeredUserId = existing.id;
    }

    // Duplicate registration (mixed case) must fail with 409 EMAIL_ALREADY_EXISTS
    const dupRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `  ${DETERMINISTIC_REG_EMAIL.toUpperCase()} `,
        password: 'Phase2B-Strong-Password!2026',
        fullName: 'Duplicate User',
      });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_EXISTS');

    // Attempted isPlatformAdmin self-escalation must be rejected with 400 VALIDATION_ERROR
    const escRes = await request(app).post('/api/v1/auth/register').send({
      email: 'escalation.attempt@worksphere.local',
      password: 'Phase2B-Strong-Password!2026',
      fullName: 'Escalator',
      isPlatformAdmin: true,
    });
    expect(escRes.status).toBe(400);
    expect(escRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('logs in seeded user, issues minimal HS256 JWT, sets HttpOnly cookie, stores only SHA-256 refresh hash, and rejects invalid credentials generically', async () => {
    // Invalid password -> generic 401
    const badPw = await request(app).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: 'CompletelyWrongPassword!999',
    });
    expect(badPw.status).toBe(401);
    expect(badPw.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(badPw.body.error.message).toBe('Invalid email or password');

    // Nonexistent email -> identical generic 401
    const badEmail = await request(app).post('/api/v1/auth/login').send({
      email: 'nonexistent.user@worksphere.local',
      password: 'CompletelyWrongPassword!999',
    });
    expect(badEmail.status).toBe(401);
    expect(badEmail.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(badEmail.body.error.message).toBe('Invalid email or password');

    // Valid login (mixed case email)
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({
        email: `  ${ALPHA_OWNER_EMAIL.toUpperCase()} `,
        password: seedPassword,
      });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.id).toBe(ALPHA_OWNER_ID);
    expect(loginRes.body.user).not.toHaveProperty('passwordHash');
    expect(loginRes.body).not.toHaveProperty('refreshToken');

    // Verify JWT claims strictly limited to sub, isPlatformAdmin, jti, iat, exp
    const decoded = jwt.verify(loginRes.body.accessToken as string, env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
    }) as jwt.JwtPayload;
    expect(Object.keys(decoded).sort()).toEqual(['exp', 'iat', 'isPlatformAdmin', 'jti', 'sub']);
    expect(decoded.sub).toBe(ALPHA_OWNER_ID);
    expect(decoded).not.toHaveProperty('organizationId');
    expect(decoded).not.toHaveProperty('role');

    // Verify /api/v1/auth/me works with Bearer JWT
    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.accessToken as string}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.id).toBe(ALPHA_OWNER_ID);

    // Verify no plaintext refresh token is persisted in PostgreSQL
    const rawRefreshToken = extractCookieValue(loginRes.headers['set-cookie'], REFRESH_COOKIE_NAME);
    const expectedHash = hashRefreshToken(rawRefreshToken);

    const stored = await dbPools.appDb.withUserTx(ALPHA_OWNER_ID, (c) =>
      c.query<{ token_hash: string }>(
        'SELECT token_hash FROM public.refresh_tokens WHERE token_hash = $1',
        [expectedHash],
      ),
    );
    expect(stored.rowCount).toBe(1);
    expect(stored.rows[0]?.token_hash).toBe(expectedHash);
    expect(stored.rows[0]?.token_hash).not.toBe(rawRefreshToken);
  });

  it('sets Secure cookie attribute when COOKIE_SECURE=true', async () => {
    const secureEnv = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'true',
      RATE_LIMIT_MAX_REQUESTS: '500',
      AUTH_RATE_LIMIT_MAX_REQUESTS: '500',
    });
    const secureApp = createApp({ env: secureEnv, dbPools, logger });

    const res = await request(secureApp).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: seedPassword,
    });
    expect(res.status).toBe(200);
    const cookieHdr = getCookieHeader(res.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(cookieHdr).toContain('HttpOnly');
    expect(cookieHdr).toContain('SameSite=Lax');
    expect(cookieHdr).toContain('Secure');
  });

  it('rotates refresh tokens transactionally, detects reuse of rotated token, revokes entire family, and writes platform audit event', async () => {
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: seedPassword,
    });
    expect(loginRes.status).toBe(200);
    const t1 = extractCookieValue(loginRes.headers['set-cookie'], REFRESH_COOKIE_NAME);
    const t1Lookup = await dbPools.authDb.findRefreshToken(hashRefreshToken(t1));
    expect(t1Lookup).not.toBeNull();
    const familyId = t1Lookup!.token_family_id;

    // 1. Valid rotation: T1 -> T2
    const trustedOrigin = env.CORS_ORIGINS[0]!;
    const rotRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(rotRes.status).toBe(200);
    expect(typeof rotRes.body.accessToken).toBe('string');
    const t2 = extractCookieValue(rotRes.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(t2).not.toBe(t1);

    const t1AfterRot = await dbPools.authDb.findRefreshToken(hashRefreshToken(t1));
    const t2Lookup = await dbPools.authDb.findRefreshToken(hashRefreshToken(t2));
    expect(t1AfterRot?.revoked_at).not.toBeNull();
    expect(t1AfterRot?.replaced_by_id).toBe(t2Lookup?.id);
    expect(t2Lookup?.token_family_id).toBe(familyId);
    expect(t2Lookup?.revoked_at).toBeNull();

    // 2. Reuse attack: replaying T1 must return 401 REFRESH_TOKEN_REUSE_DETECTED and revoke T2
    const replayRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.code).toBe('REFRESH_TOKEN_REUSE_DETECTED');

    // 3. Entire family is now revoked — T2 can no longer be used
    const t2AfterReuse = await dbPools.authDb.findRefreshToken(hashRefreshToken(t2));
    expect(t2AfterReuse?.revoked_at).not.toBeNull();

    const t2Attempt = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t2}`);
    expect(t2Attempt.status).toBe(401);
    expect(t2Attempt.body.error.code).toBe('REFRESH_TOKEN_REUSE_DETECTED');

    // 4. Verify AUTH_REFRESH_TOKEN_REUSE_DETECTED audit event recorded via worksphere_platform_auditor
    const auditLogs = await dbPools.platformAuditDb.listLogs({ limit: 25, offset: 0 });
    const reuseAudit = auditLogs.rows.find(
      (r) => r.action === 'AUTH_REFRESH_TOKEN_REUSE_DETECTED' && r.resource_id === familyId,
    );
    expect(reuseAudit).toBeDefined();
    expect(reuseAudit?.actor_id).toBe(ALPHA_OWNER_ID);
  });

  it('handles concurrent refresh attempts safely with FOR UPDATE and revokes family on parallel replay', async () => {
    const trustedOrigin = env.CORS_ORIGINS[0]!;
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: seedPassword,
    });
    const t1 = extractCookieValue(loginRes.headers['set-cookie'], REFRESH_COOKIE_NAME);

    // Two parallel refresh calls with the exact same T1
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/v1/auth/refresh')
        .set('Origin', trustedOrigin)
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`),
      request(app)
        .post('/api/v1/auth/refresh')
        .set('Origin', trustedOrigin)
        .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    const winner = r1.status === 200 ? r1 : r2;
    const loser = r1.status === 401 ? r1 : r2;
    expect(loser.body.error.code).toBe('REFRESH_TOKEN_REUSE_DETECTED');

    // Because the second parallel request detected reuse of T1, the winner's new token T2
    // was also revoked — preventing any replayed token from leaving a valid session alive
    const t2 = extractCookieValue(winner.headers['set-cookie'], REFRESH_COOKIE_NAME);
    const afterRace = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t2}`);
    expect(afterRace.status).toBe(401);
  });

  it('revokes single session on logout and isolates logout-all strictly to the authenticated user', async () => {
    const trustedOrigin = env.CORS_ORIGINS[0]!;
    // User A creates 2 sessions; User B creates 1 session
    const aLogin1 = await request(app).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: seedPassword,
    });
    const aLogin2 = await request(app).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: seedPassword,
    });
    const bLogin1 = await request(app).post('/api/v1/auth/login').send({
      email: BETA_OWNER_EMAIL,
      password: seedPassword,
    });

    const aToken1 = extractCookieValue(aLogin1.headers['set-cookie'], REFRESH_COOKIE_NAME);
    const aToken2 = extractCookieValue(aLogin2.headers['set-cookie'], REFRESH_COOKIE_NAME);
    const bToken1 = extractCookieValue(bLogin1.headers['set-cookie'], REFRESH_COOKIE_NAME);

    // 1. Single-session logout revokes only aToken1
    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${aToken1}`);
    expect(logoutRes.status).toBe(200);
    expect(getCookieHeader(logoutRes.headers['set-cookie'], REFRESH_COOKIE_NAME)).toContain(
      'Expires=Thu, 01 Jan 1970',
    );

    const a1AfterLogout = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${aToken1}`);
    expect(a1AfterLogout.status).toBe(401);

    // aToken2 is still active before logout-all (different family)
    const a2Rot = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${aToken2}`);
    expect(a2Rot.status).toBe(200);
    const aToken2Next = extractCookieValue(a2Rot.headers['set-cookie'], REFRESH_COOKIE_NAME);

    // 2. User A calls logout-all -> revokes User A's remaining sessions ONLY
    const logoutAllRes = await request(app)
      .post('/api/v1/auth/logout-all')
      .set('Authorization', `Bearer ${a2Rot.body.accessToken as string}`);
    expect(logoutAllRes.status).toBe(200);
    expect(logoutAllRes.body.revokedCount).toBeGreaterThanOrEqual(1);

    const a2AfterLogoutAll = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${aToken2Next}`);
    expect(a2AfterLogoutAll.status).toBe(401);

    // 3. Cross-user session isolation: User B's session is completely unaffected!
    const bRefreshRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${bToken1}`);
    expect(bRefreshRes.status).toBe(200);
    expect(bRefreshRes.body.user.id).toBe(BETA_OWNER_ID);
  });

  it('enforces explicit CSRF/Origin protection on cookie-authenticated refresh and logout endpoints', async () => {
    const trustedOrigin = env.CORS_ORIGINS[0]!;
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: ALPHA_OWNER_EMAIL,
      password: seedPassword,
    });
    expect(loginRes.status).toBe(200);
    const t1 = extractCookieValue(loginRes.headers['set-cookie'], REFRESH_COOKIE_NAME);

    // 1. Missing Origin and Referer -> 403 CSRF_ORIGIN_DENIED (on both /refresh and /logout)
    const missingBothRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(missingBothRefresh.status).toBe(403);
    expect(missingBothRefresh.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    const missingBothLogout = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(missingBothLogout.status).toBe(403);
    expect(missingBothLogout.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    // 2. Malformed Referer -> 403 CSRF_ORIGIN_DENIED
    const malformedReferer = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Referer', 'not-a-valid-url')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(malformedReferer.status).toBe(403);
    expect(malformedReferer.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    // 3. Sec-Fetch-Site: cross-site rejected even with trusted Origin -> 403 CSRF_ORIGIN_DENIED
    const crossSiteFetch = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', trustedOrigin)
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(crossSiteFetch.status).toBe(403);
    expect(crossSiteFetch.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    // 4. Untrusted Origin rejected -> 403
    const untrustedOrigin = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', 'https://attacker.example.com')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(untrustedOrigin.status).toBe(403);

    // 5. Same-site sibling subdomain rejected (via Referer and standalone requireTrustedOrigin without CORS)
    const siblingReferer = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Referer', 'http://evil.localhost:3000/steal')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(siblingReferer.status).toBe(403);
    expect(siblingReferer.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    // Standalone middleware test (no CORS middleware) proving exact origin matching & sibling subdomain rejection
    const standalone = express();
    standalone.use(requestIdMiddleware);
    standalone.post(
      '/csrf-check',
      createRequireTrustedOriginMiddleware(['https://app.worksphere.local']),
      (_req, res) => {
        res.status(200).json({ ok: true });
      },
    );
    standalone.use(createErrorHandler(logger));

    const siblingSubdomainOrigin = await request(standalone)
      .post('/csrf-check')
      .set('Origin', 'https://evil.app.worksphere.local');
    expect(siblingSubdomainOrigin.status).toBe(403);
    expect(siblingSubdomainOrigin.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    const untrustedStandaloneOrigin = await request(standalone)
      .post('/csrf-check')
      .set('Origin', 'https://attacker.example.com');
    expect(untrustedStandaloneOrigin.status).toBe(403);
    expect(untrustedStandaloneOrigin.body.error.code).toBe('CSRF_ORIGIN_DENIED');

    // 6. Missing Origin with trusted Referer -> 200 (rotates T1 -> T2)
    const trustedRefererRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Referer', `${trustedOrigin}/dashboard?tab=tasks`)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t1}`);
    expect(trustedRefererRefresh.status).toBe(200);
    const t2 = extractCookieValue(trustedRefererRefresh.headers['set-cookie'], REFRESH_COOKIE_NAME);

    // 7. Trusted Origin accepted -> 200 on logout
    const trustedOriginLogout = await request(app)
      .post('/api/v1/auth/logout')
      .set('Origin', trustedOrigin)
      .set('Cookie', `${REFRESH_COOKIE_NAME}=${t2}`);
    expect(trustedOriginLogout.status).toBe(200);
  });
});
