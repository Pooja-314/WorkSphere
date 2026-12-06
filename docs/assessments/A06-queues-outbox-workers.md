# A06 — Background Queues, Transactional Outbox Relay & Worker Foundation

## 1. Architecture Overview

Phase 4 Batch 4A implements the dedicated `@worksphere/worker` process (`apps/worker/`) connecting exclusively as the least-privileged `worksphere_app` PostgreSQL role and local Redis (`127.0.0.1:6379`) via BullMQ.

```text
API (withTenantTx)
  └── INSERT business row + task_activities + public.outbox_events (PENDING)
                                │
                                ▼
Worker OutboxRelay (worksphere_app)
  1. private.outbox_list_pending_org_ids(limit, maxAttempts)  [SECURITY DEFINER -> org UUIDs only]
  2. For each orgId -> withTenantTx(orgId) [SET LOCAL app.current_org_id + FORCE RLS]
  3. SELECT ... FOR UPDATE SKIP LOCKED LIMIT batchSize
  4. BullMQ domainEvents.add(..., { jobId: outbox_<sha256(idempotencyKey)> })
  5. UPDATE public.outbox_events SET status = 'PUBLISHED', attempts = attempts + 1, published_at = now()
     (or status = 'FAILED', attempts = attempts + 1, last_error = sanitizedError)
  6. Exhausted events (attempts >= maxAttempts) -> BullMQ dead-letter queue (dlq_<sha256>)
```

## 2. Security & Least-Privilege Guarantees

- **Exclusive `worksphere_app` Runtime Role**: [env.ts](file:///c:/Users/LENOVO/OneDrive/Desktop/WorkSphere/apps/worker/src/config/env.ts) strictly rejects `worksphere_bootstrap`, `worksphere_admin`, `worksphere_auth_definer`, `worksphere_authenticator`, `worksphere_platform_auditor`, and `postgres`.
- **Hardened Org-ID Discovery (Migration 0004)**: `private.outbox_list_pending_org_ids(p_limit, p_max_attempts)` is owned by `worksphere_auth_definer` with `SET search_path = pg_catalog`, `EXECUTE` granted exclusively to `worksphere_app`, and column-level `SELECT (organization_id, status, attempts, created_at)` only on `public.outbox_events` — returning **zero payloads, event IDs, or correlation IDs**.
- **Tenant Isolation (`FORCE RLS`)**: Every outbox claim and status update runs inside `WorkerDbClient.withTenantTx(organizationId)` with `SET LOCAL app.current_org_id`.
- **Credential Redaction**: Structured Pino logs and persisted `outbox_events.last_error` redact PostgreSQL/Redis connection strings and secrets.

## 3. Delivery Guarantees & Failure Recovery

### At-Least-Once Delivery + Mandatory Downstream Idempotency

- **Status Semantics:** `outbox_events.status = 'PUBLISHED'` means the event was **enqueued into Redis BullMQ (`domain-events`)**, not that downstream consumers finished processing it.
- **Concurrent Relay Instances:** `FOR UPDATE SKIP LOCKED` inside `withTenantTx(orgId)` ensures multiple worker replicas claim disjoint rows without blocking, double-claiming, or crossing tenant boundaries.
- **Deterministic BullMQ Job IDs & Eviction Window:** `deriveDeterministicJobId(idempotencyKey)` computes `outbox_<sha256(idempotencyKey)>` (colon-free, BullMQ-safe). Completed jobs are retained with `removeOnComplete: { age: 3600, count: 1000 }` to maximize best-effort deduplication across post-enqueue/pre-commit crash recovery. However, if a completed job is evicted from Redis before PostgreSQL commits `PUBLISHED`, BullMQ will accept a re-enqueued job on relay restart. Therefore, **end-to-end delivery is strictly at-least-once**, and downstream consumers (Batch 4B `notification_deliveries(organization_id, idempotency_key)`, Batch 4C `workflow_executions`) **must** enforce PostgreSQL-level idempotency.
- **Exponential Backoff for Transient Infrastructure Outages:** Configurable `OUTBOX_BACKOFF_BASE_MS` (default `2000ms`) and `OUTBOX_BACKOFF_MAX_MS` (default `30000ms`) pace relay retries (`2s → 4s → 8s → 16s → 30s`) when Redis or PostgreSQL raises transient connectivity errors (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `Connection is closed`, etc.). Intermediate poll ticks are skipped (`backedOff: true`) without claiming rows or burning `attempts`, preventing a brief Redis outage from exhausting `OUTBOX_MAX_ATTEMPTS` within 5 seconds. Any successful publish resets backoff to `0`.
- **Terminal `PUBLISHED` State, Durable `FAILED` Events & DLQ:** `trg_outbox_events_transition` strictly forbids `PUBLISHED → PENDING|FAILED`. Events reaching `attempts >= OUTBOX_MAX_ATTEMPTS` remain durably stored in `public.outbox_events` (`status = 'FAILED'`, sanitized `last_error`) and are best-effort routed to the `dead-letter` BullMQ queue (`dlq_<sha256>`).

## 4. Operational Recovery Procedures

- **Start local infrastructure:** `npm run infra:up` (PostgreSQL `5432`, Redis `6379` with `--appendonly yes`, Mailpit `1025/8025`, MinIO `9000/9001`).
- **Run worker in dev:** `npm run dev -w @worksphere/worker`.
- **Graceful Shutdown:** `SIGINT` and `SIGTERM` stop the poll timer, await any in-flight `runOnce()` batch so PostgreSQL transactions finish cleanly, close BullMQ queues/Redis, and drain the PostgreSQL pool.
- **Prolonged Redis Outage Recovery:**
  1. During the outage, exponential backoff spaces out relay attempts while preserving un-published events in PostgreSQL.
  2. If the outage lasts longer than the backoff budget and rows reach `status = 'FAILED'` with `attempts >= OUTBOX_MAX_ATTEMPTS`, no data is lost.
  3. Once Redis is healthy, operators inspect `public.outbox_events` (scoped per tenant) and replay specific rows by transitioning `FAILED → PENDING` (explicitly permitted by `trg_outbox_events_transition`; note `attempts` is preserved for auditability, or `OUTBOX_MAX_ATTEMPTS` may be raised temporarily for recovery).
- **DLQ Inspection:** Exhausted events are recorded in `<BULLMQ_QUEUE_PREFIX>:dead-letter` with `outboxEventId`, `organizationId`, `correlationId`, `attempts`, and sanitized `lastError`.

## 5. Idempotent Domain Event Consumers & Notifications API (Phase 4 Batch 4B)

### Supported Event Contracts (`apps/worker/src/consumers/event.schemas.ts`)

| `event_type`                                                                               | Recipient Resolution                                                | Notification Type     | Validation                                                                                                  |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `task.created`                                                                             | `payload.assigneeId` (excluding `actorId`)                          | `TASK_ASSIGNED`       | Strict Zod + `payload.organizationId === envelope.organizationId` + live task & active org membership check |
| `task.assigned`                                                                            | `payload.newValues.assigneeId` (excluding `actorId`)                | `TASK_ASSIGNED`       | Same                                                                                                        |
| `task.status_changed`                                                                      | Authoritative `public.tasks.assignee_id` (excluding `actorId`)      | `TASK_STATUS_CHANGED` | Same                                                                                                        |
| `comment.created`                                                                          | Authoritative `public.tasks.assignee_id` (excluding `authorId`)     | `COMMENT_ADDED`       | Same                                                                                                        |
| `attachment.uploaded`                                                                      | Authoritative `public.tasks.assignee_id` (excluding `uploadedById`) | `ATTACHMENT_ADDED`    | Same                                                                                                        |
| `task.updated`, `task.deleted`, `comment.updated`, `comment.deleted`, `attachment.deleted` | None (`NO_ACTION`)                                                  | —                     | Recognized non-notification events                                                                          |

### Atomic PostgreSQL-Backed Idempotency (Zero-Migration `SAVEPOINT` Pattern)

`WorkerNotificationRepository.createNotificationIdempotently` executes inside `withTenantTx(organizationId)`:

1. Creates `SAVEPOINT sp_idempotent_notify`.
2. Inserts into `public.notifications`.
3. Inserts into `public.notification_deliveries` (`channel = 'IN_APP'`, `status = 'SENT'`, `idempotency_key = "in_app:<eventIdempotencyKey>:<recipientUserId>"`) with `ON CONFLICT (organization_id, idempotency_key) DO NOTHING`.
4. If `rowCount === 0`, executes `ROLLBACK TO SAVEPOINT sp_idempotent_notify` — undoing the tentative `notifications` row cleanly.

This guarantees **zero duplicate notifications** under simultaneous concurrent workers AND across BullMQ completed-job eviction replays.

### Poison Message & Retry Handling

- Malformed envelopes, invalid Zod payloads, or organization ID mismatches throw BullMQ `UnrecoverableError` immediately (0 wasted retries) and route to the `dead-letter` queue.
- Unknown/unsupported `eventType` values are logged and acknowledged as `IGNORED_UNSUPPORTED` (never looping).
- Transient DB errors are retried by BullMQ with exponential backoff (`attempts: 5`, `delay: 1000ms`), routing to `dead-letter` only upon exhaustion.

### Notifications REST API (`/api/v1/organizations/:orgId/notifications`)

All endpoints require authentication + verified organization membership (`org:read`) and strictly isolate every query by `WHERE organization_id = $1 AND user_id = $2` under `FORCE RLS`:

- `GET /api/v1/organizations/:orgId/notifications` (paginated, `unreadOnly=true|false`, returns `unreadCount`)
- `GET /api/v1/organizations/:orgId/notifications/unread-count`
- `GET /api/v1/organizations/:orgId/notifications/:notificationId`
- `PATCH /api/v1/organizations/:orgId/notifications/:notificationId/read`
- `POST /api/v1/organizations/:orgId/notifications/read-all`
- `DELETE /api/v1/organizations/:orgId/notifications/:notificationId`
