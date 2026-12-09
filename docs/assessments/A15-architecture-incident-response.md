# Assessment 15 — System Architecture & Incident Response Runbooks

## 1. System Architecture Diagram

```mermaid
flowchart TD
    Client["Browser / API Client"] -->|HTTPS 443| Caddy["Caddy Reverse Proxy (worksphere_edge)"]

    subgraph AppPlane ["Application Plane (worksphere_app, internal)"]
        Caddy -->|"/*"| Web["Next.js Web (apps/web :3000)"]
        Caddy -->|"/api/*, /health, /ready"| API["Express Core API (apps/api :4000)"]
        Caddy -->|"/analytics/*"| Analytics["FastAPI Analytics (apps/analytics :8000)"]
        API -->|"ANALYTICS_SERVICE_TOKEN (JSON task snapshots)"| Analytics
        Worker["Outbox Relay & BullMQ Worker (apps/worker)"]
    end

    subgraph DataPlane ["Data Plane (worksphere_data, internal)"]
        PG[("PostgreSQL 16\n23 Tables | 6 Roles | FORCE RLS")]
        Redis[("Redis 7 (AOF)\nBullMQ Queues & DLQ")]
        MinIO[("MinIO S3 Storage\nTask Attachments")]
        Mail[("Mailpit / SMTP\nTransactional Email")]
    end

    API -->|"worksphere_app / authenticator / platform_auditor"| PG
    API -->|"S3 SigV4"| MinIO
    API -->|"SMTP"| Mail
    Worker -->|"worksphere_app + SKIP LOCKED"| PG
    Worker -->|"domain-events / workflows / webhooks / dlq"| Redis
    Worker -->|"SMTP"| Mail
    Worker -->|"SSRF-Guarded HMAC POST"| ExtWebhook["External Webhook Targets"]
```

## 2. Core Multi-Tenant Entity-Relationship Diagram

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ MEMBERSHIPS : "has"
    USERS ||--o{ MEMBERSHIPS : "joins"
    USERS ||--o{ REFRESH_TOKENS : "owns"
    ORGANIZATIONS ||--o{ INVITATIONS : "issues"
    ORGANIZATIONS ||--o{ PROJECTS : "owns"
    PROJECTS ||--o{ MILESTONES : "tracks"
    PROJECTS ||--o{ TASKS : "contains"
    TASKS ||--o{ TASKS : "subtasks (parent_task_id)"
    TASKS ||--o{ COMMENTS : "has"
    TASKS ||--o{ ATTACHMENTS : "stores"
    TASKS ||--o{ TASK_ACTIVITIES : "logs (append-only)"
    ORGANIZATIONS ||--o{ OUTBOX_EVENTS : "emits"
    ORGANIZATIONS ||--o{ WORKFLOW_RULES : "defines"
    WORKFLOW_RULES ||--o{ WORKFLOW_EXECUTIONS : "runs"
    ORGANIZATIONS ||--o{ NOTIFICATIONS : "delivers"
    NOTIFICATIONS ||--o{ NOTIFICATION_DELIVERIES : "tracks (idempotency_key)"
    ORGANIZATIONS ||--o{ WEBHOOK_ENDPOINTS : "registers (AES-256-GCM)"
    WEBHOOK_ENDPOINTS ||--o{ WEBHOOK_DELIVERIES : "dispatches"
    ORGANIZATIONS ||--o{ AUDIT_LOGS : "records (append-only)"

    TASKS {
        uuid id PK
        uuid organization_id FK
        uuid project_id FK
        uuid parent_task_id FK
        uuid assignee_id FK
        text status
        text priority
        int version "Optimistic concurrency lock"
        timestamptz due_date
    }

    OUTBOX_EVENTS {
        uuid id PK
        uuid organization_id FK
        text event_type
        text idempotency_key UK
        text status "PENDING | PUBLISHED | FAILED"
        int attempts
    }
```

## 3. Transactional Outbox, Optimistic Concurrency & Webhook Flow

```mermaid
sequenceDiagram
    autonumber
    participant C1 as Client A
    participant C2 as Client B
    participant API as Express API (worksphere_app)
    participant PG as PostgreSQL 16 (FORCE RLS)
    participant Worker as Worker (Relay + Consumers)
    participant Redis as Redis 7 (BullMQ)
    participant Target as Webhook Target

    par Concurrent Task Updates (version=1)
        C1->>API: PATCH /tasks/:id (version=1, status=IN_PROGRESS)
        C2->>API: PATCH /tasks/:id (version=1, status=DONE)
    end

    API->>PG: BEGIN; SET LOCAL app.current_org_id; UPDATE tasks ... WHERE version=1 RETURNING *
    PG-->>API: Client A wins (version=2)
    API->>PG: INSERT task_activities + INSERT outbox_events (PENDING, idempotency_key) + COMMIT
    API-->>C1: 200 OK (version=2)

    API->>PG: Client B re-evaluates WHERE version=1 -> 0 rows
    API-->>C2: 409 VERSION_CONFLICT (expectedVersion=1, currentVersion=2)

    Worker->>PG: private.outbox_list_pending_org_ids()
    Worker->>PG: withTenantTx(orgId): SELECT ... FOR UPDATE SKIP LOCKED
    Worker->>Redis: Enqueue domain-events & workflows & webhooks (jobId=sha256(key))
    Worker->>PG: UPDATE outbox_events SET status='PUBLISHED', published_at=now()

    Worker->>PG: Decrypt endpoint secret (AES-256-GCM) + SSRF DNS/IP pin check
    Worker->>Target: POST payload + X-WorkSphere-Signature (HMAC-SHA256)
    Target-->>Worker: 200 OK
    Worker->>PG: UPDATE webhook_deliveries SET status='DELIVERED'
```

## 4. Incident Response Runbooks (6 Handbook Scenarios)

### Scenario 1 — Database Latency Spike

- **Detection & Symptoms:** Elevated p95/p99 latency on `/api/v1/*`, `/ready` slow or timing out, Pino logs showing high query duration, worker `OutboxRelay` batch durations rising.
- **Triage & Containment:**
  1. Check `/ready` and PostgreSQL active queries (`pg_stat_activity` for long-running queries or lock waits on `tasks` / `outbox_events`).
  2. Inspect connection pool saturation across `api` (`worksphere_app`, `worksphere_authenticator`, `worksphere_platform_auditor`) and `worker`.
  3. Identify missing index scans or lock contention (`pg_locks`), terminate runaway ad-hoc queries if any, and temporarily throttle `OUTBOX_BATCH_SIZE` / `OUTBOX_POLL_INTERVAL_MS` to prioritize interactive API traffic.
- **Recovery & Verification:** Confirm `/ready` latency returns to `<50ms`, verify zero stuck `IN_PROGRESS` locks, and confirm `outbox_events` `PENDING` backlog drains cleanly.
- **Architectural Safeguards:** Bounded query limits (`limit <= 100`), indexed composite tenant keys `(organization_id, ...)`, `FOR UPDATE SKIP LOCKED` in outbox relay (preventing worker lock contention), and `pg_advisory_xact_lock` scoped strictly per `(orgId, projectId)` or `(orgId, ruleId, eventId)`.

### Scenario 2 — Redis Outage

- **Detection & Symptoms:** Worker Pino logs report transient Redis errors (`ECONNREFUSED`, `ECONNRESET`, `Connection is closed`); `OutboxRelay` logs `backedOff: true`; BullMQ consumers stop draining.
- **Impact Assessment:** **Zero data loss.** Interactive API writes (`tasks`, `comments`, `attachments`, `webhooks/replay`) continue succeeding because PostgreSQL is the system of record and writes `public.outbox_events` (`status = 'PENDING'`) inside the same transaction.
- **Containment & Recovery:**
  1. Verify Redis container health (`docker compose ps redis`) and AOF integrity (`/data/appendonlydir`).
  2. During the outage, `OutboxRelay` automatically applies exponential backoff (`OUTBOX_BACKOFF_BASE_MS=2000ms` → `OUTBOX_BACKOFF_MAX_MS=30000ms`) and skips claiming rows so `attempts` are not burned.
  3. Restart/restore Redis; the next successful publish automatically resets relay backoff to `0` and drains all `PENDING` outbox rows.
  4. If an extended outage caused rows to reach `status = 'FAILED'` (`attempts >= OUTBOX_MAX_ATTEMPTS`), inspect tenant-scoped `outbox_events` and transition `FAILED → PENDING` (explicitly permitted by `trg_outbox_events_transition`) to replay safely.
- **Verification Evidence:** Verified in `apps/worker` outbox relay backoff and recovery tests (`docs/assessments/A06-queues-outbox-workers.md`).

### Scenario 3 — Duplicate Jobs / At-Least-Once Replay Storm

- **Detection & Symptoms:** Worker crash between BullMQ enqueue and PostgreSQL `COMMIT` (`PUBLISHED`), Redis restart/eviction of completed job IDs, or manual replay of previously processed events.
- **Triage & Containment:**
  1. Check `outbox_events`, `notification_deliveries`, `workflow_executions`, and `webhook_deliveries` for duplicate delivery attempts.
  2. Confirm BullMQ job IDs are deterministic (`outbox_<sha256>`, `wf_<sha256>`).
- **Architectural Safeguards (Zero Duplicate Side Effects):**
  - **Notifications:** `WorkerNotificationRepository.createNotificationIdempotently` uses `SAVEPOINT sp_idempotent_notify` + `INSERT INTO notification_deliveries ... ON CONFLICT (organization_id, idempotency_key) DO NOTHING`; if `rowCount === 0`, it rolls back to the savepoint so **zero** duplicate `notifications` rows commit.
  - **Workflows:** `WorkflowProcessor` acquires `pg_advisory_xact_lock(hashtextextended('wf_exec:<orgId>:<ruleId>:<triggerEventId>', 0))` and short-circuits existing `SUCCEEDED`/`RUNNING` executions as `DUPLICATE`.
  - **Webhooks:** `ON CONFLICT (organization_id, webhook_endpoint_id, event_id) DO NOTHING` guarantees a single delivery record per `(endpoint, event)`.
  - **Overdue Scanner:** Deterministic daily UTC idempotency keys `task.overdue:<orgId>:<taskId>:<YYYY-MM-DD>` prevent duplicate daily overdue triggers.
- **Verification Evidence:** Covered by live concurrency & replay tests in `apps/worker` (`npm run test -w @worksphere/worker`).

### Scenario 4 — External Email Provider Failure (SMTP / Resend)

- **Detection & Symptoms:** Invitation emails or workflow `SEND_NOTIFICATION` (`sendEmail: true`) deliveries fail with SMTP connection errors or 5xx responses; `notification_deliveries` rows show `channel = 'EMAIL'`, `status = 'FAILED'`.
- **Triage & Containment:**
  1. Verify SMTP/Mailpit/Resend reachability and credentials (never logging `SMTP_PASS` or `RESEND_API_KEY`).
  2. Confirm core transactional API mutations (invitations, task updates, in-app notifications) remain unaffected — in-app notifications are persisted independently of external email delivery.
  3. Inspect `public.notification_deliveries WHERE channel = 'EMAIL' AND status IN ('FAILED', 'DEAD_LETTER')` (tenant-scoped) and BullMQ `dead-letter` queue.
- **Recovery:** Restore SMTP/provider connectivity (or fail over `EMAIL_PROVIDER` configuration), then re-enqueue failed delivery jobs; PostgreSQL-level `idempotency_key` (`wf_email:<ruleId>:<triggerEventId>:<userId>`) prevents duplicate emails to recipients who already received one.

### Scenario 5 — Stale Task Updates (Capstone Optimistic Concurrency Challenge)

- **Detection & Symptoms:** Two users or automated clients concurrently edit the same task from stale UI state (`version: N`); client logs or API telemetry record `409 VERSION_CONFLICT`.
- **Expected System Behavior:**
  1. PostgreSQL executes `UPDATE public.tasks SET ..., version = version + 1 WHERE organization_id = $1 AND id = $2 AND version = $3 RETURNING *`.
  2. Exactly one writer wins, commits `version = N + 1`, writes one `task_activities` row, and writes one `outbox_events` row (`task.<event>:<taskId>:v<N+1>`).
  3. The losing writer matches `0` rows, re-reads the current version, rolls back cleanly (zero activity/outbox writes), and returns HTTP `409`:
     ```json
     {
       "error": {
         "code": "VERSION_CONFLICT",
         "message": "Task was modified by another request",
         "details": [{ "expectedVersion": 1, "currentVersion": 2 }]
       }
     }
     ```
- **Client & Operator Resolution:** The Next.js UI catches `409 VERSION_CONFLICT`, displays the conflict banner, refreshes the latest task state (`version: 2`), and lets the user merge/re-submit without silent data overwrite.
- **Verification Evidence:** Proven via concurrent `Promise.all` integration tests in `apps/api` (`docs/assessments/A02-express-core-api.md`).

### Scenario 6 — Attempted Cross-Tenant Access or Token Theft

- **Detection & Symptoms:** Spikes in `403 ORGANIZATION_ACCESS_DENIED`, `401 REFRESH_TOKEN_REUSE_DETECTED`, or `403 CORS_ORIGIN_DENIED` in structured Pino logs and `public.platform_audit_logs`.
- **Defense-in-Depth Layers Triggered:**
  1. **API Tenant Middleware (`requireTenantContext`):** Verifies live membership in `public.memberships` under `withUserTx(req.user.id)` before ever setting `app.current_org_id`. Non-members are rejected immediately with `403 ORGANIZATION_ACCESS_DENIED`.
  2. **Database `FORCE ROW LEVEL SECURITY`:** Even if an application route had a logic defect, `worksphere_app` (`NOBYPASSRLS`) cannot read or mutate rows outside `SET LOCAL app.current_org_id`.
  3. **Composite Tenant Foreign Keys:** PostgreSQL structurally rejects cross-tenant parent/project/assignee references.
  4. **Refresh Token Reuse Detection:** If a stolen refresh token is replayed after rotation, `POST /api/v1/auth/refresh` revokes the entire `token_family_id`, logs `AUTH_REFRESH_TOKEN_REUSE_DETECTED` to `public.platform_audit_logs`, clears the cookie, and forces re-authentication.
- **Incident Response Steps:**
  1. Query `GET /api/v1/platform/audit-logs` as a live-verified `PLATFORM_ADMIN` (`worksphere_platform_auditor` read-only pool) to identify affected user IDs, IPs, and `request_id` correlation trails.
  2. Query tenant-scoped `GET /api/v1/organizations/:orgId/audit-logs` as `OWNER` or `AUDITOR`.
  3. Disable compromised accounts (`users.is_active = false`), revoke active `refresh_tokens`, and rotate `JWT_ACCESS_SECRET` / `WEBHOOK_ENCRYPTION_KEYS` (incrementing `WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION` and calling `/reencrypt`) if secret compromise is suspected.
- **Verification Evidence:** Proven by live `npm run test:db` RLS penetration tests and `apps/api` RBAC/refresh-reuse suites (`docs/assessments/A04-authentication-authorization.md`).

## 5. Executable Incident Drills & Root Cause Analysis (RCA) Index

All 6 handbook scenarios are verified non-destructively via the executable drill harness [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) (run with `node infra/deploy/drills/run-incident-drills.mjs`). Execution output is archived in [`docs/evidence/incident-drills.log`](../evidence/incident-drills.log).

| Drill ID   | Handbook Scenario                      | RCA Document                                                                                       |
| ---------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `DRILL-01` | Database Latency Spike                 | [`docs/incidents/RCA-01-database-latency.md`](../incidents/RCA-01-database-latency.md)             |
| `DRILL-02` | Redis Outage & Outbox Backoff          | [`docs/incidents/RCA-02-redis-outage.md`](../incidents/RCA-02-redis-outage.md)                     |
| `DRILL-03` | Duplicate Jobs / Replay Storm          | [`docs/incidents/RCA-03-duplicate-jobs.md`](../incidents/RCA-03-duplicate-jobs.md)                 |
| `DRILL-04` | External Email Provider Failure        | [`docs/incidents/RCA-04-external-email-failure.md`](../incidents/RCA-04-external-email-failure.md) |
| `DRILL-05` | Stale Task Updates (409 Conflict)      | [`docs/incidents/RCA-05-stale-task-updates.md`](../incidents/RCA-05-stale-task-updates.md)         |
| `DRILL-06` | Cross-Tenant Access Denial (FORCE RLS) | [`docs/incidents/RCA-06-cross-tenant-access.md`](../incidents/RCA-06-cross-tenant-access.md)       |
