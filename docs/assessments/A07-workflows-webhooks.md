# A07 — Workflow Automation Engine & Outbound Webhooks

## 1. Overview

Phase 4 Batch 4C implements WorkSphere's organization-scoped workflow automation engine across `apps/api/src/modules/workflows/` and `apps/worker/src/workflows/` with **zero new database migrations** and **zero new npm dependencies**, operating over the existing `public.workflow_rules`, `public.workflow_executions`, `public.tasks`, `public.task_activities`, `public.notifications`, and `public.notification_deliveries` tables under `FORCE ROW LEVEL SECURITY`.

## 2. Workflows REST API (`/api/v1/organizations/:orgId/workflows`)

| Method   | Path                                                            | Permission                                              | Purpose                                                                                              |
| -------- | --------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/organizations/:orgId/workflows`                        | `workflow:write` (`OWNER`, `PROJECT_MANAGER`)           | Create rule with strict Zod condition & action config validation + `WORKFLOW_RULE_CREATED` audit log |
| `GET`    | `/api/v1/organizations/:orgId/workflows`                        | `workflow:read` (`OWNER`, `PROJECT_MANAGER`, `AUDITOR`) | Paginated rule listing (`triggerType`, `isActive` filters)                                           |
| `GET`    | `/api/v1/organizations/:orgId/workflows/:workflowId`            | `workflow:read`                                         | Retrieve rule details                                                                                |
| `PATCH`  | `/api/v1/organizations/:orgId/workflows/:workflowId`            | `workflow:write`                                        | Update rule name, conditions, actionConfig, or active state + `WORKFLOW_RULE_UPDATED` audit log      |
| `DELETE` | `/api/v1/organizations/:orgId/workflows/:workflowId`            | `workflow:write`                                        | Delete rule + `WORKFLOW_RULE_DELETED` audit log                                                      |
| `GET`    | `/api/v1/organizations/:orgId/workflows/:workflowId/executions` | `workflow:read`                                         | Paginated execution history (`status` filter)                                                        |

## 3. Safe Deterministic Condition Evaluation

User-defined conditions are validated strictly via Zod and evaluated by [`apps/worker/src/workflows/workflow.evaluator.ts`](../../apps/worker/src/workflows/workflow.evaluator.ts) with **zero `eval`, zero arbitrary JS, and zero dynamic expressions**:

- `match`: `'ALL'` or `'ANY'`
- `rules`: up to 10 structured items using allowlisted fields (`status`, `priority`, `projectId`, `assigneeId`, `newStatus`, `previousStatus`) and allowlisted operators (`eq`, `neq`, `in`, `is_null`, `is_not_null`).
- Malformed or unexpected stored condition objects fail closed (`false`).

## 4. Event Triggers, Actions & Loop Prevention

- **Trigger Mapping:** `task.created → TASK_CREATED`, `task.status_changed → TASK_STATUS_CHANGED`, `task.overdue → TASK_OVERDUE`.
- **Queue Isolation:** `WorkerQueues.publishDomainEvent` fans out workflow-triggering events to the dedicated `workflows` BullMQ queue (`wf_<sha256(idempotencyKey)>`), isolating workflow retries/failures from notification consumers.
- **Actions:**
  - `ASSIGN_USER`: Verifies active same-org membership, atomically updates `tasks.assignee_id` (and optional `status`), increments `tasks.version`, and writes `WORKFLOW_ACTION_APPLIED` in `task_activities`.
  - `SEND_NOTIFICATION`: Creates an idempotent `IN_APP` notification (`wf_notif:<ruleId>:<triggerEventId>:<userId>`) and, when `sendEmail: true`, reserves an idempotent `EMAIL` delivery (`wf_email:<ruleId>:<triggerEventId>:<userId>`) and delivers via local Mailpit (`127.0.0.1:1025`).
  - `DISPATCH_WEBHOOK`: Sends one unsigned `POST` through the same SSRF-safe sender as outbound webhooks and marks the run `SUCCEEDED` only on a 2xx response. Placeholder `example.com` addresses are refused.
- **Recursive Loop Prevention:**
  1. Workflow-initiated task updates do **not** emit cascading outbox trigger events.
  2. `WorkflowProcessor` explicitly skips any event carrying `payload.source === 'workflow'` (`SKIPPED_LOOP_GUARD`).
  3. Maximum active rules evaluated per event is capped at `MAX_RULES_PER_EVENT = 20`.

## 5. Idempotency & Execution State Tracking

- Every rule execution acquires a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended('wf_exec:<orgId>:<ruleId>:<triggerEventId>', 0))`) inside `withTenantTx(organizationId)`.
- Existing `SUCCEEDED` or `RUNNING` executions for `(orgId, ruleId, triggerEventId)` return `DUPLICATE` immediately, preventing concurrent or replayed jobs from duplicating task mutations, notifications, or emails.
- Execution transitions strictly follow `trg_workflow_executions_transition`: `PENDING → RUNNING → SUCCEEDED | FAILED`.

---

## 6. Outbound Webhooks & Overdue Task Automation (Phase 4 Batch 4D)

Migration `202612060003_add_outbound_webhooks_and_overdue_discovery` introduces `public.webhook_endpoints`, `public.webhook_deliveries`, `private.enforce_webhook_delivery_transition()`, and `private.tasks_list_overdue_org_ids(INT)` under `FORCE ROW LEVEL SECURITY` and least-privilege grants.

### Who may receive data

Each endpoint and rule records `authorized_by_id`: the person who set its address or last turned it on. Endpoints and `DISPATCH_WEBHOOK` rules are switched off when that person is removed, leaves, or loses `webhook:write`. The worker also checks on fan-out, on every attempt including retries and replays, and once more just before the connection opens. A refused delivery stays in the history as `DEAD_LETTER`. Another manager can take over an address by turning it back on.

### 6.1 Webhooks REST API (`/api/v1/organizations/:orgId/webhooks`)

| Method   | Path                                                                  | Permission                                             | Purpose                                                                                                                       |
| -------- | --------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/organizations/:orgId/webhooks`                               | `webhook:write` (`OWNER`, `PROJECT_MANAGER`)           | Register endpoint with SSRF validation, versioned AES-256-GCM secret encryption, one-time `signingSecret` return              |
| `GET`    | `/api/v1/organizations/:orgId/webhooks`                               | `webhook:read` (`OWNER`, `PROJECT_MANAGER`, `AUDITOR`) | Paginated endpoint listing (never exposes plaintext secret or ciphertext)                                                     |
| `GET`    | `/api/v1/organizations/:orgId/webhooks/:webhookId`                    | `webhook:read`                                         | Retrieve endpoint metadata                                                                                                    |
| `PATCH`  | `/api/v1/organizations/:orgId/webhooks/:webhookId`                    | `webhook:write`                                        | Update name, SSRF-validated URL, event subscriptions, or `isActive`                                                           |
| `DELETE` | `/api/v1/organizations/:orgId/webhooks/:webhookId`                    | `webhook:write`                                        | Soft-delete (`is_active = false, deleted_at = now()`) preserving delivery history                                             |
| `POST`   | `/api/v1/organizations/:orgId/webhooks/:webhookId/rotate-secret`      | `webhook:write`                                        | Transactional (`FOR UPDATE`) secret rotation + `WEBHOOK_SECRET_ROTATED` audit log; returns new `signingSecret` once           |
| `POST`   | `/api/v1/organizations/:orgId/webhooks/:webhookId/reencrypt`          | `webhook:write`                                        | Transactional (`FOR UPDATE`) re-encryption to active key version without changing the signing secret                          |
| `GET`    | `/api/v1/organizations/:orgId/webhooks/:webhookId/deliveries`         | `webhook:read`                                         | Paginated delivery history (`status` filter)                                                                                  |
| `GET`    | `/api/v1/organizations/:orgId/webhooks/deliveries/:deliveryId`        | `webhook:read`                                         | Retrieve single delivery status and metadata                                                                                  |
| `POST`   | `/api/v1/organizations/:orgId/webhooks/deliveries/:deliveryId/replay` | `webhook:write`                                        | Authorized manual replay (`FOR UPDATE`, `replay_count + 1`, audit log + transactional `webhook.delivery_replayed` outbox row) |

### 6.2 Versioned Local Encryption Keyring & HMAC Signing

- **Keyring:** `WEBHOOK_ENCRYPTION_KEYS="1:<32+char>,2:<32+char>"` + `WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION`. Per-version 256-bit keys are derived via HKDF-SHA256 (`salt = "worksphere-webhook-enc-v" + version`).
- **Envelope:** `v1:<keyVersion>:<12B-iv-hex>:<16B-tag-hex>:<ciphertext-hex>` with AES-256-GCM AAD bound to `${organizationId}:${endpointId}`.
- **Decryption:** Cross-checks `row.secret_key_version === envelope.keyVersion` and fails closed if the key version is missing or retired.
- **Outbound Signature:** Every POST includes `X-WorkSphere-Event`, `X-WorkSphere-Delivery`, `X-WorkSphere-Timestamp`, and `X-WorkSphere-Signature: t=<unixSeconds>,v1=<hmacSha256Hex(secret, timestamp + "." + rawBody)>`.

### 6.3 SSRF Protection & Delivery Reliability

- **SSRF Guard (`apps/worker/src/webhooks/ssrfGuard.ts` & `webhook.http.ts`):** Resolves all DNS A/AAAA records fresh on every delivery attempt, blocks all private/loopback/link-local/cloud-metadata/CGNAT/ULA/multicast/IPv4-mapped-IPv6 ranges, pins the Node HTTP/HTTPS socket directly to the validated IP (preserving `Host` and TLS SNI to defeat DNS rebinding), rejects `3xx` redirects immediately (never auto-followed), and enforces strict per-attempt socket timeouts.
- **Retries, DLQ & Crash-Safe Manual Replay:** `WebhookProcessor` processes jobs on the dedicated `webhooks` BullMQ queue with bounded exponential backoff retries, PostgreSQL-backed idempotency (`ON CONFLICT (organization_id, webhook_endpoint_id, event_id) DO NOTHING`), and DLQ publication on exhaustion or non-retriable SSRF/decryption failures. Manual replay writes `status = 'PENDING'`, `replay_count + 1`, `audit_logs`, and `outbox_events` (`webhook.delivery_replayed`) in a single transaction so Redis outages can never strand a `PENDING` replay.

### 6.4 Overdue-Task Automation (`apps/worker/src/webhooks/overdue.scanner.ts`)

- Calls the audited `SECURITY DEFINER` function `private.tasks_list_overdue_org_ids(limit)` (owned by `worksphere_auth_definer`, column-level `SELECT (organization_id, status, due_date)` only on `public.tasks`), then queries overdue non-`DONE` tasks strictly inside per-tenant `withTenantTx(orgId)` and emits `task.overdue` to `public.outbox_events` with deterministic daily UTC keys `task.overdue:<orgId>:<taskId>:<YYYY-MM-DD>` + `ON CONFLICT (idempotency_key) DO NOTHING`.
