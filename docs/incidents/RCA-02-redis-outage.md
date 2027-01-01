# RCA-02 — Redis Outage & Transactional Outbox Backoff

## 1. Incident Summary

- **Scenario:** Handbook Scenario 2 — Redis Outage (`DRILL-02`).
- **Severity:** SEV-2 (Asynchronous event delivery delayed; zero interactive API outage and zero data loss).
- **Affected Components:** Redis 7 (AOF), Outbox Relay & BullMQ Consumers (`apps/worker`).
- **Summary:** When Redis becomes unreachable (`ECONNREFUSED` / `ECONNRESET` / `Connection is closed`), BullMQ job dispatch pauses. Because PostgreSQL is the transactional system of record, all API writes continue committing `public.outbox_events` (`status = 'PENDING'`) while `OutboxRelay` backs off exponentially without burning retry attempts.

## 2. Reproduction Steps

Execute the non-destructive drill harness:

```bash
node infra/deploy/drills/run-incident-drills.mjs
```

Specifically, `DRILL-02` inside [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) verifies the exact exponential backoff schedule (`2000ms -> 4000ms -> 8000ms -> 16000ms -> 30000ms -> 30000ms`), probes a closed loopback endpoint (`127.0.0.1:1`) to confirm transient infrastructure error classification (`ECONNREFUSED`), and proves inside a rolled-back `worksphere_app` transaction that `public.outbox_events` rows remain durably retained with `status = 'PENDING'` and `attempts = 0`.

## 3. Detection Signals

- **Health & Container Status:** `docker compose ps redis` reports unhealthy/exited; worker Redis `ping()` fails; API `GET /health` and `GET /ready` remain `200 OK` because interactive writes depend only on PostgreSQL.
- **Structured Logs (Pino):** `apps/worker` emits structured warnings with `backedOff: true`, `consecutiveInfraFailures`, and redacted transient error messages (`[REDACTED_REDIS_URL]`).
- **Queue / Outbox Metrics:** `public.outbox_events` count with `status = 'PENDING'` rises steadily while `attempts` remains `0` during active backoff.

## 4. Root Cause Analysis

1. **Direct Cause:** Redis container crash, network partition on `worksphere_data`, or AOF disk pressure interrupts TCP connectivity on port `6379`.
2. **Design Behavior:** Without transient-error classification and backoff, a naive relay would repeatedly claim outbox rows, increment `attempts`, and prematurely dead-letter valid events. WorkSphere's `OutboxRelay` intercepts transient infra errors (`isTransientInfraError`) and pauses claiming until Redis recovers.

## 5. Recovery Procedure

1. Inspect Redis container status and logs (`docker compose ps redis`, `docker compose logs --tail=100 redis`) and verify AOF integrity (`/data/appendonlydir`).
2. Restart or restore the Redis service (`docker compose up -d redis`) and confirm `redis-cli ping` returns `PONG`.
3. Observe `apps/worker` Pino logs: on the next poll cycle after the backoff window expires, `OutboxRelay` resets `consecutiveInfraFailures = 0` and drains all `PENDING` outbox rows automatically.
4. If an extended outage caused any rows to reach `status = 'FAILED'` (`attempts >= OUTBOX_MAX_ATTEMPTS`), transition them from `FAILED` back to `PENDING` inside a tenant-scoped transaction (permitted by `trg_outbox_events_transition`) for safe replay.

## 6. Regression Test Reference

- [`apps/worker/tests/integration/outbox-relay.integration.test.ts`](../../apps/worker/tests/integration/outbox-relay.integration.test.ts) — Verifies exponential backoff progression, zero burned attempts during Redis outage, and full backlog recovery upon reconnection.
- [`apps/worker/tests/unit/worker-env-and-jobid.test.ts`](../../apps/worker/tests/unit/worker-env-and-jobid.test.ts) — Verifies worker Redis configuration and backoff defaults.

## 7. Recurrence Prevention Controls

- **Transactional Outbox Pattern:** API mutations write domain rows and `public.outbox_events` in a single atomic PostgreSQL transaction — decoupling interactive availability from Redis uptime.
- **Capped Exponential Backoff:** `computeBackoffDelayMs` (`OUTBOX_BACKOFF_BASE_MS=2000`, `OUTBOX_BACKOFF_MAX_MS=30000`) prevents tight retry loops and log storms.
- **Redis AOF Persistence:** Redis runs with append-only file (`AOF`) enabled so queued BullMQ jobs survive container restarts.
- **Credential Redaction:** `sanitizeErrorMessage` strips `redis://` / `rediss://` URLs from all logs and `last_error` columns.
