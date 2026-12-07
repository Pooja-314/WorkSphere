#!/usr/bin/env node
/**
 * WorkSphere Executable Incident Response Drills (Assessment 15)
 *
 * Runs non-destructive, deterministic simulations for all 6 handbook incident
 * scenarios without taking down shared infrastructure or altering existing data:
 *   1. Database Latency Spike (statement_timeout -> 57014 query_canceled & recovery)
 *   2. Redis Outage (exponential backoff + closed loopback refusal + outbox retention)
 *   3. Duplicate Jobs / Replay Storm (SHA-256 jobId + PG unique & SAVEPOINT idempotency)
 *   4. External Email Provider Failure (closed loopback SMTP refusal + safe error capture)
 *   5. Stale Task Updates (optimistic concurrency version conflict -> 409 semantics)
 *   6. Cross-Tenant Access Denial (PostgreSQL FORCE RLS + fail-closed unset context)
 *
 * Security & Hygiene Guarantees:
 * - Refuses to run when NODE_ENV === 'production'.
 * - Connects strictly via worksphere_app (DATABASE_URL) — never weakens RLS.
 * - All synthetic DB mutations execute inside rolled-back transactions (zero committed rows).
 * - Never prints secrets, passwords, tokens, or raw connection URLs.
 * - Verifies zero [DRILL-*] leftover rows before exiting.
 */

import 'dotenv/config';
import crypto from 'node:crypto';
import net from 'node:net';
import { Client } from 'pg';

const ALPHA_ORG_ID = '20000000-0000-4000-8000-000000000001';
const BETA_ORG_ID = '20000000-0000-4000-8000-000000000002';
const ALPHA_PROJECT_ID = '40000000-0000-4000-8000-000000000001';
const ALPHA_OWNER_ID = '10000000-0000-4000-8000-000000000011';

const TRANSIENT_INFRA_ERROR_PATTERN =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EPIPE|Connection is closed|READONLY|LOADING|max retries per request|timeout|terminating connection|too many clients/i;

function log(line) {
  process.stdout.write(`${line}\n`);
}

function assertSafeDrillEnvironment() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('REFUSED: run-incident-drills.mjs must NEVER run in production.');
  }
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required in .env to execute incident drills.');
  }
  const parsed = new URL(dbUrl);
  if (parsed.username !== 'worksphere_app') {
    throw new Error(
      `REFUSED: incident drills must run as least-privilege role worksphere_app, got ${parsed.username}.`,
    );
  }
  return dbUrl;
}

function sanitizeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED_DB_URL]')
    .replace(/rediss?:\/\/[^\s]+/gi, '[REDACTED_REDIS_URL]')
    .replace(/(password|pass|secret|token|apikey|api_key)=[^\s&;]+/gi, '$1=[REDACTED]')
    .slice(0, 300);
}

/**
 * Matches apps/worker/src/outbox/outbox.relay.ts computeBackoffDelayMs.
 */
function computeBackoffDelayMs(consecutiveFailures, baseMs, maxMs) {
  if (consecutiveFailures <= 0) {
    return 0;
  }
  const safeBase = Math.max(1, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const exponent = Math.min(consecutiveFailures - 1, 20);
  return Math.min(safeMax, safeBase * 2 ** exponent);
}

/**
 * Matches apps/worker/src/queues/bullmq.ts deriveDeterministicJobId.
 */
function deriveDeterministicJobId(idempotencyKey, prefix = 'outbox') {
  const digest = crypto.createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
  return `${prefix}_${digest}`;
}

/**
 * Probes a TCP endpoint with a bounded timeout and returns the normalized error code.
 */
function probeTcpRefusal(host, port, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;

    const done = (fn, value) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        fn(value);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      done(reject, new Error(`Expected refused connection on ${host}:${port}, but connected.`));
    });
    socket.once('timeout', () => {
      done(resolve, { code: 'ETIMEDOUT', message: `Connection to ${host}:${port} timed out` });
    });
    socket.once('error', (err) => {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'TCP_ERROR';
      done(resolve, { code, message: sanitizeErrorMessage(err) });
    });
  });
}

/**
 * Allocates an ephemeral loopback port and immediately closes it so SMTP failure
 * simulation hits a deterministically closed local port.
 */
function allocateClosedLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral loopback port.')));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function runDrill1DatabaseLatency(client) {
  const startedAt = Date.now();
  let capturedPgCode = null;

  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout = '100ms'");
    await client.query('SELECT pg_sleep(0.15)');
    throw new Error('Expected pg_sleep(0.15) to be canceled by 100ms statement_timeout.');
  } catch (err) {
    capturedPgCode = err && typeof err === 'object' && 'code' in err ? String(err.code) : null;
    await client.query('ROLLBACK');
  }

  if (capturedPgCode !== '57014') {
    throw new Error(`Expected PostgreSQL SQLSTATE 57014 (query_canceled), got ${capturedPgCode}`);
  }

  const recoveryStart = Date.now();
  const recoveryRes = await client.query('SELECT 1 AS ok');
  const recoveryMs = Date.now() - recoveryStart;

  if (recoveryRes.rows[0]?.ok !== 1) {
    throw new Error('Recovery query SELECT 1 did not return expected result.');
  }

  return {
    durationMs: Date.now() - startedAt,
    details: `timeout SQLSTATE=${capturedPgCode} (query_canceled), recovery SELECT 1 latency=${recoveryMs}ms`,
  };
}

async function runDrill2RedisOutage(client, runId) {
  const startedAt = Date.now();
  const schedule = [1, 2, 3, 4, 5, 6].map((attempt) =>
    computeBackoffDelayMs(attempt, 2000, 30_000),
  );
  const expected = [2000, 4000, 8000, 16000, 30000, 30000];
  if (JSON.stringify(schedule) !== JSON.stringify(expected)) {
    throw new Error(`Backoff mismatch: expected ${expected.join(',')}, got ${schedule.join(',')}`);
  }

  const probe = await probeTcpRefusal('127.0.0.1', 1, 1500);
  const classifiedTransient =
    TRANSIENT_INFRA_ERROR_PATTERN.test(probe.code) ||
    TRANSIENT_INFRA_ERROR_PATTERN.test(probe.message);
  if (!classifiedTransient) {
    throw new Error(`Expected transient infra classification for ${probe.code}: ${probe.message}`);
  }

  // Verify outbox event remains safely persisted as PENDING with attempts=0 in rolled-back tx
  const idempotencyKey = `drill.redis:${runId}`;
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [ALPHA_ORG_ID]);
    const insertRes = await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key, status, attempts
       )
       VALUES ($1, 'task.updated', 'task', $2, $3::jsonb, $4, $5, 'PENDING', 0)
       RETURNING status, attempts`,
      [
        ALPHA_ORG_ID,
        crypto.randomUUID(),
        JSON.stringify({ drill: true, scenario: 'redis-outage', tag: `[DRILL-REDIS-${runId}]` }),
        `corr-${runId}`,
        idempotencyKey,
      ],
    );
    const row = insertRes.rows[0];
    if (!row || row.status !== 'PENDING' || row.attempts !== 0) {
      throw new Error('Outbox row was not retained as PENDING with attempts=0.');
    }
  } finally {
    await client.query('ROLLBACK');
  }

  return {
    durationMs: Date.now() - startedAt,
    details: `backoff=[${schedule.join(',')}ms], probe=${probe.code} (transient=true), outbox retained PENDING/attempts=0 (rolled back)`,
  };
}

async function runDrill3DuplicateJobIdempotency(client, runId) {
  const startedAt = Date.now();
  const key = `task.assigned:${ALPHA_ORG_ID}:${runId}:v1`;
  const jobId1 = deriveDeterministicJobId(key, 'outbox');
  const jobId2 = deriveDeterministicJobId(key, 'outbox');
  if (jobId1 !== jobId2 || jobId1.includes(':') || !/^outbox_[0-9a-f]{64}$/.test(jobId1)) {
    throw new Error(`Invalid deterministic jobId derivation: ${jobId1} vs ${jobId2}`);
  }

  let outboxDuplicateBlocked = false;
  let deliveryDuplicateBlocked = false;
  let committedNotifCountInTx = 0;

  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [ALPHA_ORG_ID]);
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [ALPHA_OWNER_ID]);

    const aggId = crypto.randomUUID();
    const outboxKey = `drill.idemp.outbox:${runId}`;
    const firstOutbox = await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key
       )
       VALUES ($1, 'task.created', 'task', $2, $3::jsonb, $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [ALPHA_ORG_ID, aggId, JSON.stringify({ drill: true }), `corr-${runId}`, outboxKey],
    );
    const dupOutbox = await client.query(
      `INSERT INTO public.outbox_events (
         organization_id, event_type, aggregate_type, aggregate_id,
         payload, correlation_id, idempotency_key
       )
       VALUES ($1, 'task.created', 'task', $2, $3::jsonb, $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [ALPHA_ORG_ID, aggId, JSON.stringify({ drill: true }), `corr-${runId}`, outboxKey],
    );
    outboxDuplicateBlocked = firstOutbox.rowCount === 1 && dupOutbox.rowCount === 0;

    // Verify notification_deliveries composite unique (organization_id, idempotency_key) + SAVEPOINT rollback
    const deliveryKey = `drill.idemp.notify:${runId}`;
    const notifTitle = `[DRILL-IDEMP-${runId}]`;

    const createIdempotentNotif = async () => {
      await client.query('SAVEPOINT sp_drill_idempotent_notify');
      const notifRes = await client.query(
        `INSERT INTO public.notifications (organization_id, user_id, type, title, body, metadata)
         VALUES ($1, $2, 'TASK_ASSIGNED', $3, 'Drill notification', '{}'::jsonb)
         RETURNING id`,
        [ALPHA_ORG_ID, ALPHA_OWNER_ID, notifTitle],
      );
      const deliveryRes = await client.query(
        `INSERT INTO public.notification_deliveries (
           organization_id, notification_id, idempotency_key, channel, status, attempts, updated_at
         )
         VALUES ($1, $2, $3, 'IN_APP', 'SENT', 1, now())
         ON CONFLICT (organization_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [ALPHA_ORG_ID, notifRes.rows[0].id, deliveryKey],
      );
      if (deliveryRes.rowCount === 0) {
        await client.query('ROLLBACK TO SAVEPOINT sp_drill_idempotent_notify');
        return false;
      }
      await client.query('RELEASE SAVEPOINT sp_drill_idempotent_notify');
      return true;
    };

    const firstCreated = await createIdempotentNotif();
    const secondCreated = await createIdempotentNotif();
    deliveryDuplicateBlocked = firstCreated === true && secondCreated === false;

    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.notifications WHERE organization_id = $1 AND title = $2`,
      [ALPHA_ORG_ID, notifTitle],
    );
    committedNotifCountInTx = countRes.rows[0]?.cnt ?? -1;
  } finally {
    await client.query('ROLLBACK');
  }

  if (!outboxDuplicateBlocked || !deliveryDuplicateBlocked || committedNotifCountInTx !== 1) {
    throw new Error(
      `Idempotency verification failed: outboxBlocked=${outboxDuplicateBlocked}, deliveryBlocked=${deliveryDuplicateBlocked}, notifCount=${committedNotifCountInTx}`,
    );
  }

  return {
    durationMs: Date.now() - startedAt,
    details: `jobId=${jobId1.slice(0, 23)}... (deterministic), outbox unique=enforced, notification_deliveries SAVEPOINT dedup=enforced (1 row in tx, rolled back)`,
  };
}

async function runDrill4ExternalEmailFailure() {
  const startedAt = Date.now();
  const closedPort = await allocateClosedLoopbackPort();
  const probe = await probeTcpRefusal('127.0.0.1', closedPort, 1500);

  if (probe.code !== 'ECONNREFUSED' && probe.code !== 'ETIMEDOUT') {
    throw new Error(`Expected ECONNREFUSED or ETIMEDOUT on closed SMTP port, got ${probe.code}`);
  }
  if (/password|secret|token/i.test(probe.message)) {
    throw new Error('Captured SMTP error unexpectedly contained sensitive keyword.');
  }

  return {
    durationMs: Date.now() - startedAt,
    details: `closed loopback SMTP 127.0.0.1:${closedPort} safely captured error=${probe.code} with zero credential leakage`,
  };
}

async function runDrill5StaleTaskUpdate(client, runId) {
  const startedAt = Date.now();
  const drillTitle = `[DRILL-STALE-${runId}]`;

  let winnerVersion = null;
  let staleMatchedRows = null;
  let observedCurrentVersion = null;
  let observedStatus = null;
  let activityCount = null;

  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [ALPHA_ORG_ID]);
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [ALPHA_OWNER_ID]);

    const createdRes = await client.query(
      `INSERT INTO public.tasks (
         organization_id, project_id, title, status, priority, version, updated_at
       )
       VALUES ($1, $2, $3, 'TODO', 'MEDIUM', 1, now())
       RETURNING id, version`,
      [ALPHA_ORG_ID, ALPHA_PROJECT_ID, drillTitle],
    );
    const taskId = createdRes.rows[0].id;

    // Writer A wins version 1 -> 2
    const writerARes = await client.query(
      `UPDATE public.tasks
       SET status = 'IN_PROGRESS', version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND version = $3
       RETURNING version, status`,
      [ALPHA_ORG_ID, taskId, 1],
    );
    winnerVersion = writerARes.rows[0]?.version ?? null;

    await client.query(
      `INSERT INTO public.task_activities (
         organization_id, task_id, actor_id, action, old_values, new_values, task_version, request_id
       )
       VALUES ($1, $2, $3, 'TASK_UPDATED', $4::jsonb, $5::jsonb, $6, $7)`,
      [
        ALPHA_ORG_ID,
        taskId,
        ALPHA_OWNER_ID,
        JSON.stringify({ status: 'TODO' }),
        JSON.stringify({ status: 'IN_PROGRESS' }),
        2,
        `req-drill-a-${runId}`,
      ],
    );

    // Writer B attempts stale update with expectedVersion=1 -> 0 rows -> HTTP 409 VERSION_CONFLICT
    const writerBRes = await client.query(
      `UPDATE public.tasks
       SET status = 'DONE', version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND version = $3
       RETURNING version`,
      [ALPHA_ORG_ID, taskId, 1],
    );
    staleMatchedRows = writerBRes.rowCount;

    const currentRes = await client.query(
      `SELECT version, status FROM public.tasks WHERE organization_id = $1 AND id = $2`,
      [ALPHA_ORG_ID, taskId],
    );
    observedCurrentVersion = currentRes.rows[0]?.version ?? null;
    observedStatus = currentRes.rows[0]?.status ?? null;

    const actRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.task_activities WHERE organization_id = $1 AND task_id = $2`,
      [ALPHA_ORG_ID, taskId],
    );
    activityCount = actRes.rows[0]?.cnt ?? null;
  } finally {
    await client.query('ROLLBACK');
  }

  if (
    winnerVersion !== 2 ||
    staleMatchedRows !== 0 ||
    observedCurrentVersion !== 2 ||
    observedStatus !== 'IN_PROGRESS' ||
    activityCount !== 1
  ) {
    throw new Error(
      `Optimistic concurrency check failed: winnerVersion=${winnerVersion}, staleMatched=${staleMatchedRows}, currentVersion=${observedCurrentVersion}, status=${observedStatus}, activities=${activityCount}`,
    );
  }

  return {
    durationMs: Date.now() - startedAt,
    details: `writerA=v2 (IN_PROGRESS), writerB(expected=v1) matched=0 -> 409 VERSION_CONFLICT (current=v2), activities=${activityCount}, rolled back cleanly`,
  };
}

async function runDrill6CrossTenantAccess(client) {
  const startedAt = Date.now();
  let alphaOwnCount = 0;
  let crossTenantBetaCount = -1;
  let unsetContextCount = -1;

  // 1) Scoped to Alpha: can read Alpha rows, gets 0 rows when querying Beta
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [ALPHA_ORG_ID]);
    const alphaRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.tasks WHERE organization_id = $1`,
      [ALPHA_ORG_ID],
    );
    alphaOwnCount = alphaRes.rows[0]?.cnt ?? 0;

    const betaRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.tasks WHERE organization_id = $1`,
      [BETA_ORG_ID],
    );
    crossTenantBetaCount = betaRes.rows[0]?.cnt ?? -1;
  } finally {
    await client.query('ROLLBACK');
  }

  // 2) Unset tenant context: must fail closed (0 rows)
  await client.query('BEGIN');
  try {
    const unsetRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.tasks`);
    unsetContextCount = unsetRes.rows[0]?.cnt ?? -1;
  } finally {
    await client.query('ROLLBACK');
  }

  if (alphaOwnCount < 1 || crossTenantBetaCount !== 0 || unsetContextCount !== 0) {
    throw new Error(
      `FORCE RLS check failed: alphaOwn=${alphaOwnCount}, crossTenantBeta=${crossTenantBetaCount}, unsetContext=${unsetContextCount}`,
    );
  }

  return {
    durationMs: Date.now() - startedAt,
    details: `Alpha context saw alphaTasks=${alphaOwnCount}, betaTasks=${crossTenantBetaCount} (FORCE RLS blocked); unset context saw tasks=${unsetContextCount} (fail-closed)`,
  };
}

async function verifyZeroLeftoverDrillRows(client) {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [ALPHA_ORG_ID]);
    const taskRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.tasks WHERE title LIKE '[DRILL-%'`,
    );
    const outboxRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.outbox_events WHERE idempotency_key LIKE 'drill.%'`,
    );
    const notifRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.notifications WHERE title LIKE '[DRILL-%'`,
    );
    const leftover =
      (taskRes.rows[0]?.cnt ?? 0) + (outboxRes.rows[0]?.cnt ?? 0) + (notifRes.rows[0]?.cnt ?? 0);
    if (leftover !== 0) {
      throw new Error(`Detected ${leftover} leftover [DRILL-*] rows after drill execution.`);
    }
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  const dbUrl = assertSafeDrillEnvironment();
  const runId = crypto.randomBytes(4).toString('hex');
  const client = new Client({ connectionString: dbUrl });

  log(`=== WorkSphere Incident Response Drills (runId=${runId}) ===`);
  log(`Timestamp: ${new Date().toISOString()}`);
  log('Role: worksphere_app (FORCE RLS active, non-destructive rolled-back transactions)');
  log('');

  await client.connect();
  const drills = [
    { id: 'DRILL-01', name: 'Database Latency Spike', fn: () => runDrill1DatabaseLatency(client) },
    {
      id: 'DRILL-02',
      name: 'Redis Outage & Backoff',
      fn: () => runDrill2RedisOutage(client, runId),
    },
    {
      id: 'DRILL-03',
      name: 'Duplicate Job Idempotency',
      fn: () => runDrill3DuplicateJobIdempotency(client, runId),
    },
    {
      id: 'DRILL-04',
      name: 'External Email Failure',
      fn: () => runDrill4ExternalEmailFailure(),
    },
    {
      id: 'DRILL-05',
      name: 'Stale Task Update (409 Conflict)',
      fn: () => runDrill5StaleTaskUpdate(client, runId),
    },
    {
      id: 'DRILL-06',
      name: 'Cross-Tenant Access Denial (FORCE RLS)',
      fn: () => runDrill6CrossTenantAccess(client),
    },
  ];

  let passed = 0;
  let failed = 0;

  try {
    for (const drill of drills) {
      try {
        const result = await drill.fn();
        passed += 1;
        log(`[PASS] ${drill.id} — ${drill.name} (${result.durationMs}ms): ${result.details}`);
      } catch (err) {
        failed += 1;
        log(`[FAIL] ${drill.id} — ${drill.name}: ${sanitizeErrorMessage(err)}`);
      }
    }

    await verifyZeroLeftoverDrillRows(client);
    log('');
    log('[PASS] HYGIENE — Verified 0 leftover [DRILL-*] rows in PostgreSQL.');
  } finally {
    await client.end();
  }

  log('');
  log(`Summary: ${passed}/${drills.length} drills passed, ${failed} failed.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`[FATAL] Incident drill runner failed: ${sanitizeErrorMessage(err)}\n`);
  process.exitCode = 1;
});
