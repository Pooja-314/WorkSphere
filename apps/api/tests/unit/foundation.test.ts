import crypto from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/lib/logger.js';
import { createApp } from '../../src/app.js';
import { validateRequest } from '../../src/middleware/validate.js';
import { createAuthenticateMiddleware } from '../../src/middleware/authenticate.js';
import { AppDbClient } from '../../src/db/appDb.js';
import type { DbPools } from '../../src/db/dbPools.js';
import type { Pool, PoolClient } from 'pg';

function makeValidRawEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: 'test',
    PORT: '4000',
    LOG_LEVEL: 'silent',
    CORS_ORIGINS: 'http://localhost:3000',
    DATABASE_URL: 'postgresql://worksphere_app:test_app_pass@127.0.0.1:5432/worksphere',
    DATABASE_AUTH_URL:
      'postgresql://worksphere_authenticator:test_auth_pass@127.0.0.1:5432/worksphere',
    DATABASE_PLATFORM_AUDIT_URL:
      'postgresql://worksphere_platform_auditor:test_auditor_pass@127.0.0.1:5432/worksphere',
    JWT_ACCESS_SECRET: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0',
    JWT_ACCESS_TTL: '15m',
    JWT_REFRESH_TTL_DAYS: '7',
    COOKIE_SECRET: 'z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3i2h1g0',
    COOKIE_DOMAIN: 'localhost',
    COOKIE_SECURE: 'false',
    EMAIL_PROVIDER: 'memory',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1025',
    EMAIL_FROM: 'noreply@worksphere.local',
    RATE_LIMIT_WINDOW_MS: '60000',
    RATE_LIMIT_MAX_REQUESTS: '5',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '3',
    ...overrides,
  };
}

function makeMockDbPools(pingResult = true): DbPools {
  return {
    appDb: {
      ping: async () => pingResult,
      close: async () => undefined,
    } as unknown as DbPools['appDb'],
    authDb: {
      ping: async () => pingResult,
      close: async () => undefined,
    } as unknown as DbPools['authDb'],
    platformAuditDb: {
      ping: async () => pingResult,
      close: async () => undefined,
    } as unknown as DbPools['platformAuditDb'],
    closeAll: async () => undefined,
  };
}

describe('Phase 2A — Environment Validation (Zod)', () => {
  it('accepts valid role-isolated runtime configuration', () => {
    const env = parseEnv(makeValidRawEnv());
    expect(env.NODE_ENV).toBe('test');
    expect(env.PORT).toBe(4000);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(env.COOKIE_SECURE).toBe(false);
  });

  it('rejects worksphere_admin or worksphere_bootstrap in runtime DATABASE_URL', () => {
    expect(() =>
      parseEnv(
        makeValidRawEnv({
          DATABASE_URL: 'postgresql://worksphere_admin:pass@127.0.0.1:5432/worksphere',
        }),
      ),
    ).toThrow(/MUST NOT use privileged or migration role "worksphere_admin"/);

    expect(() =>
      parseEnv(
        makeValidRawEnv({
          DATABASE_AUTH_URL: 'postgresql://worksphere_bootstrap:pass@127.0.0.1:5432/worksphere',
        }),
      ),
    ).toThrow(/MUST NOT use privileged or migration role "worksphere_bootstrap"/);
  });

  it('rejects weak or placeholder JWT_ACCESS_SECRET and wildcard CORS_ORIGINS', () => {
    expect(() => parseEnv(makeValidRawEnv({ JWT_ACCESS_SECRET: 'too-short-secret' }))).toThrow(
      /at least 32 characters/,
    );

    expect(() =>
      parseEnv(
        makeValidRawEnv({
          JWT_ACCESS_SECRET: 'replace_with_32_plus_char_random_secret_for_local_dev',
        }),
      ),
    ).toThrow(/placeholder/);

    expect(() => parseEnv(makeValidRawEnv({ CORS_ORIGINS: '*' }))).toThrow(/wildcard/);
  });

  it('requires COOKIE_SECURE=true in production', () => {
    expect(() =>
      parseEnv(makeValidRawEnv({ NODE_ENV: 'production', COOKIE_SECURE: 'false' })),
    ).toThrow(/COOKIE_SECURE must be true/);
  });

  it('rejects the development fallback ANALYTICS_SERVICE_TOKEN in production without leaking it', () => {
    const prodBase = {
      NODE_ENV: 'production',
      COOKIE_SECURE: 'true',
      WEBHOOK_ENCRYPTION_KEYS: `1:${crypto.randomBytes(32).toString('hex')}`,
    };

    // Omitted token falls back to dev default and must be rejected in production
    let omittedError = '';
    try {
      parseEnv(makeValidRawEnv(prodBase));
    } catch (err) {
      omittedError = err instanceof Error ? err.message : String(err);
    }
    expect(omittedError).toMatch(/ANALYTICS_SERVICE_TOKEN must not use the development fallback/);
    expect(omittedError).not.toContain('dev-local-analytics-service-token-change-in-prod');

    // Explicitly passing the dev fallback must also be rejected in production
    expect(() =>
      parseEnv(
        makeValidRawEnv({
          ...prodBase,
          ANALYTICS_SERVICE_TOKEN: 'dev-local-analytics-service-token-change-in-prod',
        }),
      ),
    ).toThrow(/ANALYTICS_SERVICE_TOKEN must not use the development fallback/);
  });

  it('accepts an externally supplied ANALYTICS_SERVICE_TOKEN in production and preserves dev/test fallback', () => {
    const prodToken = crypto.randomBytes(32).toString('hex');
    const prodEnv = parseEnv(
      makeValidRawEnv({
        NODE_ENV: 'production',
        COOKIE_SECURE: 'true',
        WEBHOOK_ENCRYPTION_KEYS: `1:${crypto.randomBytes(32).toString('hex')}`,
        ANALYTICS_SERVICE_TOKEN: prodToken,
      }),
    );
    expect(prodEnv.NODE_ENV).toBe('production');
    expect(prodEnv.ANALYTICS_SERVICE_TOKEN).toBe(prodToken);

    const devEnv = parseEnv(makeValidRawEnv({ NODE_ENV: 'development' }));
    expect(devEnv.ANALYTICS_SERVICE_TOKEN).toBeTruthy();

    const testEnv = parseEnv(makeValidRawEnv({ NODE_ENV: 'test' }));
    expect(testEnv.ANALYTICS_SERVICE_TOKEN).toBeTruthy();
  });
});

describe('Phase 2A — Express Security Foundation, Health & Readiness', () => {
  const env = parseEnv(makeValidRawEnv());
  const logger = createLogger('silent', 'test');

  it('serves GET /health with 200 and X-Request-Id header propagation', async () => {
    const app = createApp({ env, dbPools: makeMockDbPools(true), logger });

    const res = await request(app).get('/health').set('X-Request-Id', 'req-custom-12345678');
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-custom-12345678');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body.status).toBe('ok');
    expect(res.body.requestId).toBe('req-custom-12345678');
  });

  it('serves GET /ready with 200 when all 3 DB pools ping cleanly and 503 when unhealthy', async () => {
    const healthyApp = createApp({ env, dbPools: makeMockDbPools(true), logger });
    const okRes = await request(healthyApp).get('/ready');
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe('ready');
    expect(okRes.body.checks).toEqual({ appDb: true, authDb: true, platformAuditDb: true });

    const unhealthyApp = createApp({ env, dbPools: makeMockDbPools(false), logger });
    const failRes = await request(unhealthyApp).get('/ready');
    expect(failRes.status).toBe(503);
    expect(failRes.body.status).toBe('not_ready');
    expect(failRes.body.checks).toEqual({ appDb: false, authDb: false, platformAuditDb: false });
  });

  it('enforces strict CORS allowlist and rejects disallowed origins with 403', async () => {
    const app = createApp({ env, dbPools: makeMockDbPools(true), logger });

    const allowed = await request(app).get('/health').set('Origin', 'http://localhost:3000');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');

    const denied = await request(app).get('/health').set('Origin', 'https://evil.example.com');
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('CORS_ORIGIN_DENIED');
    expect(denied.body.error.requestId).toBeTruthy();
  });

  it('validates requests with Zod, verifies JWT foundation, hides internal errors, and enforces rate limit', async () => {
    const userId = crypto.randomUUID();
    const authenticate = createAuthenticateMiddleware(env.JWT_ACCESS_SECRET);
    const echoSchema = z.object({ name: z.string().min(3) });

    const app = createApp({
      env,
      dbPools: makeMockDbPools(true),
      logger,
      mountApiRoutes: (router) => {
        router.post('/echo', validateRequest({ body: echoSchema }), (req, res) => {
          res.status(200).json({ name: req.body.name, requestId: req.requestId });
        });
        router.get('/protected', authenticate, (req, res) => {
          res.status(200).json({ user: req.user, requestId: req.requestId });
        });
        router.get('/boom', () => {
          throw new Error('secret database password should never leak');
        });
      },
    });

    // 1. Zod validation error
    const badBody = await request(app).post('/api/v1/echo').send({ name: 'a' });
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.code).toBe('VALIDATION_ERROR');
    expect(badBody.body.error.requestId).toBeTruthy();

    // 2. Missing JWT -> 401
    const noAuth = await request(app).get('/api/v1/protected');
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe('MISSING_ACCESS_TOKEN');

    // 3. Valid JWT -> 200
    const token = jwt.sign(
      { sub: userId, isPlatformAdmin: false, jti: 'jti-test-1' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', expiresIn: '5m' },
    );
    const okAuth = await request(app)
      .get('/api/v1/protected')
      .set('Authorization', `Bearer ${token}`);
    expect(okAuth.status).toBe(200);
    expect(okAuth.body.user).toEqual({ id: userId, isPlatformAdmin: false, jti: 'jti-test-1' });

    // 4. Unhandled error never leaks message or stack trace
    const boom = await request(app).get('/api/v1/boom');
    expect(boom.status).toBe(500);
    expect(boom.body.error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(boom.body.error.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(boom.body)).not.toContain('secret database password');

    // 5. Rate limit exceeded (RATE_LIMIT_MAX_REQUESTS = 5; 4 requests above + 1 more = 5, 6th returns 429)
    await request(app).get('/api/v1/protected');
    const limited = await request(app).get('/api/v1/protected');
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(limited.body.error.requestId).toBeTruthy();
  });
});

describe('Phase 2A — AppDbClient Transaction Safety', () => {
  function makeMockPool(options: { failRollback?: boolean } = {}) {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const releaseCalls: Array<boolean | Error | undefined> = [];

    const mockClient = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql === 'ROLLBACK' && options.failRollback) {
          throw new Error('connection terminated unexpectedly');
        }
        return { rows: [], rowCount: 0 };
      },
      release: (destroy?: boolean | Error) => {
        releaseCalls.push(destroy);
      },
    } as unknown as PoolClient;

    const mockPool = {
      connect: async () => mockClient,
      end: async () => undefined,
    } as unknown as Pool;

    return { mockPool, queries, releaseCalls };
  }

  it('commits normal transactions and releases the connection normally (release(false))', async () => {
    const { mockPool, queries, releaseCalls } = makeMockPool();
    const db = new AppDbClient(
      'postgresql://worksphere_app:pass@127.0.0.1:5432/worksphere',
      mockPool,
    );

    const out = await db.withTenantTx(
      { organizationId: 'org-1', userId: 'user-1' },
      async (client) => {
        await client.query('SELECT 1');
        return 'ok';
      },
    );

    expect(out).toBe('ok');
    expect(queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      "SELECT pg_catalog.set_config('app.current_org_id', $1, true)",
      "SELECT pg_catalog.set_config('app.current_user_id', $1, true)",
      'SELECT 1',
      'COMMIT',
    ]);
    expect(releaseCalls).toEqual([false]);
  });

  it('rolls back after application errors and releases the connection normally (release(false))', async () => {
    const { mockPool, queries, releaseCalls } = makeMockPool();
    const db = new AppDbClient(
      'postgresql://worksphere_app:pass@127.0.0.1:5432/worksphere',
      mockPool,
    );

    await expect(
      db.withUserTx('user-1', async () => {
        throw new Error('APP_DOMAIN_FAILURE');
      }),
    ).rejects.toThrow('APP_DOMAIN_FAILURE');

    expect(queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      "SELECT pg_catalog.set_config('app.current_user_id', $1, true)",
      'ROLLBACK',
    ]);
    expect(releaseCalls).toEqual([false]);
  });

  it('destroys the connection (release(true)) when ROLLBACK itself fails', async () => {
    const { mockPool, queries, releaseCalls } = makeMockPool({ failRollback: true });
    const db = new AppDbClient(
      'postgresql://worksphere_app:pass@127.0.0.1:5432/worksphere',
      mockPool,
    );

    await expect(
      db.withUserTx('user-1', async () => {
        throw new Error('INITIAL_QUERY_FAILURE');
      }),
    ).rejects.toThrow('INITIAL_QUERY_FAILURE');

    expect(queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      "SELECT pg_catalog.set_config('app.current_user_id', $1, true)",
      'ROLLBACK',
    ]);
    expect(releaseCalls).toEqual([true]);
  });
});
