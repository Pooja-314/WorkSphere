# RCA-01 — Database Latency Spike & Query Timeout

## 1. Incident Summary

- **Scenario:** Handbook Scenario 1 — Database Latency Spike (`DRILL-01`).
- **Severity:** SEV-2 (Degraded API & Worker throughput; zero data loss).
- **Affected Components:** Express Core API (`apps/api`), Outbox Relay & BullMQ Worker (`apps/worker`), PostgreSQL 16 (`worksphere_app` pool).
- **Summary:** A sudden spike in PostgreSQL query execution latency (e.g., lock contention on hot tenant tables or runaway unindexed scans) causes interactive API queries and `/ready` probes to exceed latency budgets and trigger statement cancellations (`SQLSTATE 57014 query_canceled`).

## 2. Reproduction Steps

Execute the non-destructive drill harness against the local PostgreSQL instance:

```bash
node infra/deploy/drills/run-incident-drills.mjs
```

Specifically, `DRILL-01` inside [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) connects as `worksphere_app`, opens a read-only transaction with `SET LOCAL statement_timeout = '100ms'`, executes `SELECT pg_sleep(0.15)` to deterministically trigger PostgreSQL `57014` (`query_canceled`), rolls back cleanly, and verifies normal low-latency recovery via `SELECT 1 AS ok`.

## 3. Detection Signals

- **Health & Readiness Probes:** `GET /ready` (Express API) exhibits elevated latency (`>50ms`) or returns HTTP `503` when pool checkout or DB probe times out; `GET /health` remains `200 OK` (process liveness).
- **Structured Logs (Pino):** API request logs show elevated `responseTime` on `/api/v1/*` and PostgreSQL error code `57014` (`query_canceled`) or pool acquisition timeouts; Worker logs show rising `OutboxRelay` poll batch durations.
- **Database Telemetry:** `pg_stat_activity` reveals long-running active queries or `wait_event_type = 'Lock'`; `pg_locks` highlights blocked transactions on `public.tasks` or `public.outbox_events`.

## 4. Root Cause Analysis

1. **Direct Cause:** Long-running queries or lock waits hold PostgreSQL connections open, exhausting the bounded `worksphere_app` connection pool and stalling concurrent tenant requests.
2. **Contributing Factors:** Unbounded pagination, missing composite tenant indexes `(organization_id, ...)`, or aggressive background worker polling (`OUTBOX_BATCH_SIZE` / `OUTBOX_POLL_INTERVAL_MS`) competing with interactive API traffic during load spikes.

## 5. Recovery Procedure

1. Query `GET /ready` and inspect `pg_stat_activity` (`state = 'active'`, `now() - query_start > interval '5 seconds'`) to identify offending queries or blocking PIDs.
2. Terminate runaway ad-hoc queries safely with `SELECT pg_cancel_backend(<pid>);` (falling back to `pg_terminate_backend(<pid>)` only if cancellation hangs).
3. Temporarily throttle worker `OUTBOX_BATCH_SIZE` and increase `OUTBOX_POLL_INTERVAL_MS` to prioritize interactive API connections.
4. Verify `GET /ready` latency returns to `<50ms`, zero blocked locks remain in `pg_locks`, and `public.outbox_events` (`status = 'PENDING'`) drains normally.

## 6. Regression Test Reference

- [`apps/api/tests/unit/foundation.test.ts`](../../apps/api/tests/unit/foundation.test.ts) — Verifies `/health` and `/ready` readiness contract and structured error handling.
- [`apps/worker/tests/integration/outbox-relay.integration.test.ts`](../../apps/worker/tests/integration/outbox-relay.integration.test.ts) — Verifies `FOR UPDATE SKIP LOCKED` non-blocking outbox claiming and bounded batching.

## 7. Recurrence Prevention Controls

- **Bounded Queries & Composite Indexes:** All list endpoints enforce strict pagination limits (`limit <= 100`) and query indexed composite tenant keys `(organization_id, ...)`.
- **Non-Blocking Worker Claims:** `OutboxRepository` claims rows using `FOR UPDATE SKIP LOCKED` so concurrent worker replicas never block each other or interactive API writers.
- **Scoped Advisory Locks:** `pg_advisory_xact_lock` is scoped strictly per `(orgId, projectId)` or `(orgId, ruleId, eventId)` and automatically released on transaction commit/rollback.
- **Pool Isolation:** Separate least-privilege pools (`worksphere_app`, `worksphere_authenticator`, `worksphere_platform_auditor`) prevent audit or auth bursts from starving core tenant queries.
