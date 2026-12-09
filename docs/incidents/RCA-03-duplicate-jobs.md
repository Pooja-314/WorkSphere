# RCA-03 — Duplicate Jobs & At-Least-Once Replay Storm

## 1. Incident Summary

- **Scenario:** Handbook Scenario 3 — Duplicate Jobs / At-Least-Once Replay Storm (`DRILL-03`).
- **Severity:** SEV-3 (Duplicate queue deliveries attempted; zero duplicate user-visible side effects).
- **Affected Components:** Outbox Relay (`apps/worker`), BullMQ Queues (`domain-events`, `workflows`, `webhooks`), PostgreSQL (`outbox_events`, `notification_deliveries`, `workflow_executions`, `webhook_deliveries`).
- **Summary:** Under at-least-once delivery semantics, a worker crash between BullMQ enqueue and PostgreSQL `COMMIT`, Redis eviction of completed job IDs, or manual event replay can deliver the same domain event multiple times. Multi-layer idempotency guarantees zero duplicate notifications, workflow executions, or webhook deliveries.

## 2. Reproduction Steps

Execute the non-destructive drill harness:

```bash
node infra/deploy/drills/run-incident-drills.mjs
```

Specifically, `DRILL-03` inside [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) proves:

1. `deriveDeterministicJobId` produces identical, colon-free `outbox_<sha256>` BullMQ job IDs for repeated inputs.
2. `public.outbox_events` enforces uniqueness on `idempotency_key` (`ON CONFLICT (idempotency_key) DO NOTHING` returns `rowCount === 0`).
3. `public.notification_deliveries` enforces composite uniqueness on `(organization_id, idempotency_key)` with `SAVEPOINT` rollback so duplicate deliveries leave exactly one `notifications` row inside the transaction (then rolled back cleanly).

## 3. Detection Signals

- **Structured Logs (Pino):** Worker consumers log deduplicated skips (`duplicate: true`, workflow execution status `DUPLICATE`, or `notificationCreated: false`) with matching `correlationId` and `idempotencyKey`.
- **Database Telemetry:** Queries against `public.workflow_executions`, `public.notification_deliveries`, and `public.webhook_deliveries` show `attempts >= 1` with strictly one row per `(organization_id, idempotency_key)` / `(organization_id, webhook_endpoint_id, event_id)`.
- **Queue Telemetry:** BullMQ `domain-events` / `workflows` / `webhooks` show deduplicated `jobId` hits or re-enqueued jobs after worker restart.

## 4. Root Cause Analysis

1. **Direct Cause:** Distributed two-phase commit between PostgreSQL and Redis does not exist; a crash after `queue.add(...)` and before `UPDATE outbox_events SET status = 'PUBLISHED'` leaves the row `PENDING` for the next relay poll.
2. **Secondary Cause:** BullMQ `removeOnComplete` (`age: 3600, count: 1000`) provides best-effort deduplication only within its retention window, so consumers must never rely solely on Redis for exactly-once side effects.

## 5. Recovery Procedure

1. Inspect worker logs to confirm whether duplicate deliveries were caused by a worker restart, Redis eviction, or operator replay.
2. Verify zero duplicate rows exist in `public.notifications`, `public.notification_deliveries`, `public.workflow_executions`, and `public.webhook_deliveries` for the affected `correlation_id`.
3. If any poisoned job landed in the BullMQ `dead-letter` queue, inspect its sanitized `lastError`, fix the underlying bug, and replay safely — PostgreSQL unique constraints automatically suppress already-applied side effects.

## 6. Regression Test Reference

- [`apps/worker/tests/unit/worker-env-and-jobid.test.ts`](../../apps/worker/tests/unit/worker-env-and-jobid.test.ts) — Verifies deterministic SHA-256 `jobId` derivation.
- [`apps/worker/tests/integration/domain-consumer.integration.test.ts`](../../apps/worker/tests/integration/domain-consumer.integration.test.ts) — Verifies concurrent duplicate event replay produces zero duplicate notifications via `SAVEPOINT` + unique constraint.
- [`apps/worker/tests/integration/workflow-engine.integration.test.ts`](../../apps/worker/tests/integration/workflow-engine.integration.test.ts) — Verifies `pg_advisory_xact_lock` short-circuiting of duplicate workflow executions.
- [`apps/worker/tests/integration/webhooks-overdue.integration.test.ts`](../../apps/worker/tests/integration/webhooks-overdue.integration.test.ts) — Verifies webhook delivery `ON CONFLICT DO NOTHING` and daily overdue scanner idempotency keys.

## 7. Recurrence Prevention Controls

- **Deterministic BullMQ Job IDs:** `outbox_<sha256>` and `wf_<sha256>` eliminate delimiter collisions and deduplicate in-flight retries in Redis.
- **PostgreSQL Unique Constraints & Savepoints:** `outbox_events(idempotency_key)`, `notification_deliveries(organization_id, idempotency_key)` with `SAVEPOINT sp_idempotent_notify`, and `webhook_deliveries(organization_id, webhook_endpoint_id, event_id)` enforce strict database-level idempotency.
- **Transaction-Scoped Advisory Locks:** `WorkflowProcessor` serializes concurrent executions per `(orgId, ruleId, triggerEventId)` via `pg_advisory_xact_lock`.
