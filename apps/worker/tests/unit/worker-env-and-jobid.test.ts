import { parseWorkerEnv } from '../../src/config/env.js';
import { deriveDeterministicJobId } from '../../src/queues/bullmq.js';
import { computeBackoffDelayMs, isTransientInfraError } from '../../src/outbox/outbox.relay.js';

describe('Phase 4A — Worker Environment & Deterministic Job ID Unit Suite', () => {
  const validEnv = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgresql://worksphere_app:secretpass@127.0.0.1:5432/worksphere',
    REDIS_URL: 'redis://127.0.0.1:6379',
  };

  it('accepts worksphere_app DATABASE_URL and rejects privileged or wrong DB roles', () => {
    const parsed = parseWorkerEnv(validEnv);
    expect(parsed.OUTBOX_MAX_ATTEMPTS).toBe(5);
    expect(parsed.OUTBOX_BATCH_SIZE).toBe(25);
    expect(parsed.BULLMQ_QUEUE_PREFIX).toBe('worksphere');

    for (const forbiddenRole of [
      'worksphere_bootstrap',
      'worksphere_admin',
      'worksphere_auth_definer',
      'worksphere_authenticator',
      'worksphere_platform_auditor',
      'postgres',
    ]) {
      expect(() =>
        parseWorkerEnv({
          ...validEnv,
          DATABASE_URL: `postgresql://${forbiddenRole}:secretpass@127.0.0.1:5432/worksphere`,
        }),
      ).toThrow(/MUST NOT use role/);
    }
  });

  it('accepts valid Supavisor worksphere_app.<project-ref> and rejects invalid/privileged usernames', () => {
    const projectRef = 'czlhkdtwroxgrihayro';
    const otherRef = 'abcdefghijklmnopqrs';
    const poolerHost = 'aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres?sslmode=require';

    const parsed = parseWorkerEnv({
      ...validEnv,
      SUPABASE_PROJECT_REF: projectRef,
      DATABASE_URL: `postgresql://worksphere_app.${projectRef}:secretpass@${poolerHost}`,
    });
    expect(parsed.SUPABASE_PROJECT_REF).toBe(projectRef);

    // Wrong project reference
    expect(() =>
      parseWorkerEnv({
        ...validEnv,
        SUPABASE_PROJECT_REF: projectRef,
        DATABASE_URL: `postgresql://worksphere_app.${otherRef}:secretpass@${poolerHost}`,
      }),
    ).toThrow(/does not match expected SUPABASE_PROJECT_REF/);

    // Privileged / forbidden roles with Supavisor suffix
    for (const forbiddenRole of ['postgres', 'worksphere_admin', 'worksphere_authenticator']) {
      expect(() =>
        parseWorkerEnv({
          ...validEnv,
          DATABASE_URL: `postgresql://${forbiddenRole}.${projectRef}:secretpass@${poolerHost}`,
        }),
      ).toThrow(/MUST NOT use role/);
    }

    // Unexpected role, malformed usernames, missing username, and non-pooler host
    for (const badUrl of [
      `postgresql://other_role.${projectRef}:secretpass@${poolerHost}`,
      `postgresql://worksphere_app.:secretpass@${poolerHost}`,
      `postgresql://worksphere_app.short:secretpass@${poolerHost}`,
      `postgresql://worksphere_app.a.b:secretpass@${poolerHost}`,
      `postgresql://worksphere_app.${projectRef}:secretpass@127.0.0.1:5432/worksphere`,
      `postgresql://:secretpass@${poolerHost}`,
    ]) {
      expect(() => parseWorkerEnv({ ...validEnv, DATABASE_URL: badUrl })).toThrow();
    }
  });

  it('accepts Neon pooled URLs with TLS and rejects neondb_owner or missing sslmode', () => {
    const neonUrl =
      'postgresql://worksphere_app:secretpass@ep-demo-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
    expect(parseWorkerEnv({ ...validEnv, DATABASE_URL: neonUrl }).DATABASE_URL).toBe(neonUrl);

    expect(() =>
      parseWorkerEnv({
        ...validEnv,
        DATABASE_URL:
          'postgresql://neondb_owner:secretpass@ep-demo-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
      }),
    ).toThrow(/MUST NOT use role "neondb_owner"/);

    expect(() =>
      parseWorkerEnv({
        ...validEnv,
        DATABASE_URL:
          'postgresql://worksphere_app:secretpass@ep-demo-pooler.ap-southeast-1.aws.neon.tech/neondb',
      }),
    ).toThrow(/must enforce TLS/);
  });

  it('derives deterministic, colon-free SHA-256 BullMQ job IDs', () => {
    const id1 = deriveDeterministicJobId('task.created:1234:v1', 'outbox');
    const id2 = deriveDeterministicJobId('task.created:1234:v1', 'outbox');
    const id3 = deriveDeterministicJobId('task.created:1234:v2', 'outbox');
    const dlqId = deriveDeterministicJobId('task.created:1234:v1', 'dlq');

    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).not.toBe(dlqId);
    expect(id1).toMatch(/^outbox_[0-9a-f]{64}$/);
    expect(dlqId).toMatch(/^dlq_[0-9a-f]{64}$/);
    expect(id1).not.toContain(':');
  });

  it('computes bounded exponential backoff and detects transient infrastructure errors', () => {
    expect(computeBackoffDelayMs(0, 2000, 30_000)).toBe(0);
    expect(computeBackoffDelayMs(1, 2000, 30_000)).toBe(2000);
    expect(computeBackoffDelayMs(2, 2000, 30_000)).toBe(4000);
    expect(computeBackoffDelayMs(3, 2000, 30_000)).toBe(8000);
    expect(computeBackoffDelayMs(4, 2000, 30_000)).toBe(16_000);
    expect(computeBackoffDelayMs(5, 2000, 30_000)).toBe(30_000);
    expect(computeBackoffDelayMs(10, 2000, 30_000)).toBe(30_000);

    expect(isTransientInfraError(new Error('connect ECONNREFUSED 127.0.0.1:6379'))).toBe(true);
    expect(isTransientInfraError(new Error('Connection is closed.'))).toBe(true);
    expect(isTransientInfraError(new Error('Simulated persistent queue rejection'))).toBe(false);
  });
});
