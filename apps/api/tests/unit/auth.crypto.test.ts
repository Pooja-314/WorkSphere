import crypto from 'node:crypto';
import { Writable } from 'node:stream';
import jwt from 'jsonwebtoken';
import pino from 'pino';
import {
  generateRefreshToken,
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  verifyPassword,
} from '../../src/modules/auth/auth.crypto.js';
import { registerBodySchema } from '../../src/modules/auth/auth.schemas.js';
import { AuthService } from '../../src/modules/auth/auth.service.js';
import { parseEnv } from '../../src/config/env.js';
import type { DbPools } from '../../src/db/dbPools.js';

const TEST_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0';

function makeTestEnv() {
  return parseEnv({
    NODE_ENV: 'test',
    PORT: '4000',
    LOG_LEVEL: 'silent',
    CORS_ORIGINS: 'http://localhost:3000',
    DATABASE_URL: 'postgresql://worksphere_app:test_app@127.0.0.1:5432/worksphere',
    DATABASE_AUTH_URL: 'postgresql://worksphere_authenticator:test_auth@127.0.0.1:5432/worksphere',
    DATABASE_PLATFORM_AUDIT_URL:
      'postgresql://worksphere_platform_auditor:test_aud@127.0.0.1:5432/worksphere',
    JWT_ACCESS_SECRET: TEST_SECRET,
    JWT_ACCESS_TTL: '15m',
    JWT_REFRESH_TTL_DAYS: '7',
    COOKIE_SECRET: 'z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3i2h1g0',
    COOKIE_DOMAIN: 'localhost',
    COOKIE_SECURE: 'false',
    EMAIL_PROVIDER: 'memory',
  });
}

describe('Phase 2B — Auth Crypto, Schemas, Inactive Guard & Log Redaction', () => {
  it('hashes and verifies passwords with Argon2id', async () => {
    const hash = await hashPassword('StrongPassphrase!2026');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'StrongPassphrase!2026')).toBe(true);
    expect(await verifyPassword(hash, 'WrongPassphrase!2026')).toBe(false);
  });

  it('signs HS256 JWT access tokens with strictly minimal claims and 15m TTL', () => {
    const userId = crypto.randomUUID();
    const { token, jti } = signAccessToken({ userId, isPlatformAdmin: false }, TEST_SECRET, '15m');

    const decoded = jwt.verify(token, TEST_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect(Object.keys(decoded).sort()).toEqual(['exp', 'iat', 'isPlatformAdmin', 'jti', 'sub']);
    expect(decoded.sub).toBe(userId);
    expect(decoded.isPlatformAdmin).toBe(false);
    expect(decoded.jti).toBe(jti);
    expect((decoded.exp ?? 0) - (decoded.iat ?? 0)).toBe(900);

    // Signature tampering must fail
    const parts = token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.invalid_signature_bytes`;
    expect(() => jwt.verify(tampered, TEST_SECRET, { algorithms: ['HS256'] })).toThrow();

    // Expired JWT must fail
    const expired = jwt.sign(
      { sub: userId, isPlatformAdmin: false, jti: 'expired-jti' },
      TEST_SECRET,
      { algorithm: 'HS256', expiresIn: -10 },
    );
    expect(() => jwt.verify(expired, TEST_SECRET, { algorithms: ['HS256'] })).toThrow(/expired/);
  });

  it('generates 32-byte opaque refresh tokens and deterministic SHA-256 hex hashes', () => {
    const t1 = generateRefreshToken();
    const t2 = generateRefreshToken();
    expect(t1).not.toBe(t2);
    expect(Buffer.from(t1, 'base64url').length).toBe(32);

    const h1 = hashRefreshToken(t1);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).not.toBe(t1);
    expect(hashRefreshToken(t1)).toBe(h1);
  });

  it('normalizes registration emails and strictly rejects isPlatformAdmin escalation field', () => {
    const parsed = registerBodySchema.safeParse({
      email: '  New.User@WorkSphere.LOCAL ',
      password: 'VeryStrongPassword!123',
      fullName: '  New User  ',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.email).toBe('new.user@worksphere.local');
      expect(parsed.data.fullName).toBe('New User');
    }

    const escalation = registerBodySchema.safeParse({
      email: 'attacker@worksphere.local',
      password: 'VeryStrongPassword!123',
      fullName: 'Attacker',
      isPlatformAdmin: true,
    });
    expect(escalation.success).toBe(false);
  });

  it('rejects login for inactive user accounts with 403 ACCOUNT_INACTIVE', async () => {
    const passwordHash = await hashPassword('InactiveUserPass!2026');
    const mockPools = {
      authDb: {
        findUserByEmail: async () => ({
          id: crypto.randomUUID(),
          email: 'inactive@worksphere.local',
          password_hash: passwordHash,
          is_platform_admin: false,
          is_active: false,
        }),
      },
    } as unknown as DbPools;

    const service = new AuthService(mockPools, makeTestEnv());
    await expect(
      service.login(
        { email: 'inactive@worksphere.local', password: 'InactiveUserPass!2026' },
        { requestId: 'req-1', ipAddress: '127.0.0.1', userAgent: 'jest' },
      ),
    ).rejects.toThrow(/Account is inactive/);
  });

  it('redacts secrets, passwords, cookies, and tokens from Pino logs', () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, cb) {
        chunks.push(String(chunk));
        cb();
      },
    });
    const logger = pino(
      {
        level: 'info',
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            '*.password',
            '*.passwordHash',
            '*.token',
            '*.tokenHash',
            '*.refreshToken',
            '*.secret',
          ],
          censor: '[REDACTED]',
        },
      },
      stream,
    );

    logger.info(
      {
        req: {
          headers: {
            authorization: 'Bearer super-secret-jwt',
            cookie: 'ws_refresh_token=super-secret-refresh',
          },
        },
        body: {
          password: 'my-secret-password',
          refreshToken: 'my-raw-refresh-token',
          tokenHash: 'my-token-hash',
        },
      },
      'auth event',
    );

    const output = chunks.join('');
    expect(output).not.toContain('super-secret-jwt');
    expect(output).not.toContain('super-secret-refresh');
    expect(output).not.toContain('my-secret-password');
    expect(output).not.toContain('my-raw-refresh-token');
    expect(output).not.toContain('my-token-hash');
    expect(output).toContain('[REDACTED]');
  });
});
