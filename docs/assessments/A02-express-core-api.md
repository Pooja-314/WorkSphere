# A02 — Express Core API: Tasks, Subtasks, Optimistic Concurrency, Activity Timeline & Transactional Outbox

## 1. Overview

Phase 3 Batch 3B implements the WorkSphere task management domain inside `apps/api/src/modules/tasks/` with **zero new database migrations**, operating exclusively over the existing PostgreSQL schema (`public.tasks`, `public.task_activities`, `public.outbox_events`, `public.audit_logs`) using the least-privileged `worksphere_app` role and `FORCE ROW LEVEL SECURITY`.

## 2. REST API Endpoints

All endpoints require a valid JWT access token (`authenticate`) and verified organization membership (`requireTenantContext`) scoped to `:orgId`.

| Method   | Path                                                     | Permission   | Purpose                                                          |
| -------- | -------------------------------------------------------- | ------------ | ---------------------------------------------------------------- |
| `POST`   | `/api/v1/organizations/:orgId/projects/:projectId/tasks` | `task:write` | Create a task or subtask (`version = 1`)                         |
| `GET`    | `/api/v1/organizations/:orgId/projects/:projectId/tasks` | `task:read`  | Paginated, filtered project task listing                         |
| `GET`    | `/api/v1/organizations/:orgId/tasks/:taskId`             | `task:read`  | Retrieve a single task by ID                                     |
| `PATCH`  | `/api/v1/organizations/:orgId/tasks/:taskId`             | `task:write` | Optimistically locked task update (requires `version`)           |
| `DELETE` | `/api/v1/organizations/:orgId/tasks/:taskId`             | `task:write` | Delete a task with no subtasks and no immutable activity history |
| `GET`    | `/api/v1/organizations/:orgId/tasks/:taskId/activities`  | `task:read`  | Paginated append-only task activity timeline                     |

### Role Enforcement (`apps/api/src/lib/rbac.ts`)

- `OWNER`, `PROJECT_MANAGER`, `TEAM_MEMBER`: `task:read` and `task:write`.
- `AUDITOR`: `task:read` only; all `POST`, `PATCH`, and `DELETE` requests are rejected with `403 INSUFFICIENT_PERMISSIONS`.

### Filtering & Pagination

`GET /api/v1/organizations/:orgId/projects/:projectId/tasks` supports:

- `limit` (1–100, default `25`) and `offset` (≥ 0, default `0`)
- `status` (`TODO | IN_PROGRESS | IN_REVIEW | DONE | BLOCKED`)
- `priority` (`LOW | MEDIUM | HIGH | URGENT`)
- `assigneeId`, `milestoneId`, `parentTaskId`
- `dueAfter`, `dueBefore` (ISO-8601 timestamps with timezone offset)
- `search` (case-insensitive substring match on `title`)

## 3. Subtasks & Relational Integrity

Subtasks use the existing self-referencing `tasks.parent_task_id` column backed by PostgreSQL composite foreign keys:

- `(organization_id, project_id, parent_task_id) → tasks(organization_id, project_id, id) ON DELETE RESTRICT`
- `(organization_id, project_id, milestone_id) → milestones(organization_id, project_id, id) ON DELETE RESTRICT`
- `(organization_id, assignee_id) → memberships(organization_id, user_id) ON DELETE RESTRICT`

Service-layer invariants enforced inside `TaskService`:

1. **Same-project scoping**: `milestoneId` and `parentTaskId` must belong to the same `(organizationId, projectId)`.
2. **Active same-org assignee**: `assigneeId` must reference a membership in `organizationId` whose user account has `users.is_active = true`.
3. **No self-parenting**: `parentTaskId === taskId` is rejected with `400 VALIDATION_ERROR` (`TASK_SELF_PARENT_FORBIDDEN`).
4. **No circular hierarchies (including concurrent reparenting)**: Hierarchy-mutating operations (`createTask` with `parentTaskId` and `updateTask` reparenting) acquire a transaction-scoped project advisory lock (`pg_advisory_xact_lock(hashtextextended('task_hierarchy:<orgId>:<projectId>', 0))`) before traversing the upward ancestor chain via a bounded `WITH RECURSIVE` query. This prevents write-skew cycles (`A → B` and `B → A` in parallel) and concurrent depth violations without deadlocks; any cycle attempt is rejected with `400 VALIDATION_ERROR` (`TASK_CIRCULAR_HIERARCHY`).
5. **Bounded depth**: Subtask nesting is capped at `MAX_SUBTASK_DEPTH = 5` (root task = depth `0`), accounting for both upward ancestors and the reparented task's existing descendant subtree height (`SUBTASK_MAX_DEPTH_EXCEEDED`).
6. **Safe deletion**: Deleting a task with subtasks fails with `409 TASK_HAS_SUBTASKS`.

## 4. Optimistic Concurrency Control

Every `PATCH /api/v1/organizations/:orgId/tasks/:taskId` payload **must** include a positive integer `version` field (validated strictly via Zod).

Updates execute an atomic compare-and-swap in PostgreSQL:

```sql
UPDATE public.tasks
SET ..., version = version + 1, updated_at = now()
WHERE organization_id = $1
  AND id = $2
  AND version = $3
RETURNING ...
```

### Concurrent Write Behavior

When two clients concurrently submit `PATCH` requests with `version: 1`:

1. PostgreSQL acquires a row-level lock on the target row for the first transaction.
2. The winner commits `version = 2` together with its `task_activities` and `outbox_events` records.
3. The second transaction re-evaluates `WHERE version = 1` under `READ COMMITTED`, matches `0` rows, re-reads the current version (`2`), and throws `409 VERSION_CONFLICT`:

```json
{
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "Task was modified by another request",
    "details": [{ "expectedVersion": 1, "currentVersion": 2 }],
    "requestId": "..."
  }
}
```

4. The losing transaction rolls back cleanly and writes **zero** `task_activities` or `outbox_events` rows.

## 5. Append-Only Activity Timeline (`public.task_activities`)

Every task creation and successful update writes an immutable record into `public.task_activities` inside the **same** `withTenantTx` transaction:

- `TASK_CREATED` (`task_version = 1`, `old_values = null`, `new_values = initial snapshot`)
- `TASK_STATUS_CHANGED` (when `status` changes; `old_values` and `new_values` capture all changed fields)
- `TASK_ASSIGNED` (when `assigneeId` changes without a status change)
- `TASK_UPDATED` (for other mutable field updates)

Each record stores `actor_id`, `task_id`, `action`, `old_values`, `new_values`, `task_version`, and `request_id`.

Because `public.task_activities` is append-only (`REVOKE UPDATE, DELETE` + PostgreSQL trigger) and references `tasks(organization_id, id) ON DELETE RESTRICT`, tasks that already have activity history cannot be hard-deleted (`409 TASK_HAS_ACTIVITY_HISTORY`); callers should transition them to `DONE` or `BLOCKED` instead. Activity-free tasks can be deleted cleanly, recording `TASK_DELETED` in `public.audit_logs` and `task.deleted` in `public.outbox_events`.

## 6. Transactional Outbox (`public.outbox_events`)

Every committed task mutation inserts an outbox event into `public.outbox_events` within the **same database transaction** as the task mutation and activity write:

| Mutation          | `event_type`          | `aggregate_type` | Deterministic `idempotency_key`           |
| ----------------- | --------------------- | ---------------- | ----------------------------------------- |
| Create            | `task.created`        | `task`           | `task.created:<taskId>:v1`                |
| Status change     | `task.status_changed` | `task`           | `task.status_changed:<taskId>:v<version>` |
| Assignment change | `task.assigned`       | `task`           | `task.assigned:<taskId>:v<version>`       |
| General update    | `task.updated`        | `task`           | `task.updated:<taskId>:v<version>`        |
| Delete            | `task.deleted`        | `task`           | `task.deleted:<taskId>:v<version>`        |

- Every event is inserted with `status = 'PENDING'`, `attempts = 0`, and `correlation_id = req.requestId`.
- Because `version` increments strictly monotonically under atomic compare-and-swap, each committed state transition produces a globally unique, deterministic, replay-safe `idempotency_key` ready for the Phase 4 BullMQ outbox publisher.

## 7. Comments & Author Restrictions (Phase 3 Batch 3C)

| Method   | Path                                                  | Permission   | Rules                                                                                                               |
| -------- | ----------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/organizations/:orgId/tasks/:taskId/comments` | `task:write` | Creates comment authored by `req.tenant.userId`; writes `COMMENT_ADDED` activity and `comment.created` outbox event |
| `GET`    | `/api/v1/organizations/:orgId/tasks/:taskId/comments` | `task:read`  | Paginated (`limit`/`offset`), ordered `created_at ASC, id ASC`                                                      |
| `PATCH`  | `/api/v1/organizations/:orgId/comments/:commentId`    | `task:write` | Strictly **author-only** (`403 COMMENT_AUTHOR_REQUIRED` for all other users, including `OWNER`/`PROJECT_MANAGER`)   |
| `DELETE` | `/api/v1/organizations/:orgId/comments/:commentId`    | `task:write` | Allowed for **author**, `OWNER`, or `PROJECT_MANAGER` (`403 COMMENT_DELETE_FORBIDDEN` otherwise)                    |

All comment mutations and their corresponding `public.task_activities` (`COMMENT_ADDED`, `COMMENT_UPDATED`, `COMMENT_DELETED`) and `public.outbox_events` (`comment.created`, `comment.updated`, `comment.deleted`) records commit atomically inside the same `withTenantTx`.

## 8. Attachments, Local MinIO & Storage Reliability (Phase 3 Batch 3C)

### Endpoints

| Method   | Path                                                              | Permission   | Purpose                                                                                                                               |
| -------- | ----------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/organizations/:orgId/tasks/:taskId/attachments`          | `task:write` | Raw binary upload (`Content-Type` + `X-File-Name` header; bounded by `ATTACHMENT_MAX_BYTES`)                                          |
| `GET`    | `/api/v1/organizations/:orgId/tasks/:taskId/attachments`          | `task:read`  | Paginated task attachment metadata (omits internal storage key/bucket)                                                                |
| `GET`    | `/api/v1/organizations/:orgId/projects/:projectId/attachments`    | `task:read`  | Paginated project attachment metadata across project tasks                                                                            |
| `GET`    | `/api/v1/organizations/:orgId/attachments/:attachmentId`          | `task:read`  | Safe attachment metadata                                                                                                              |
| `GET`    | `/api/v1/organizations/:orgId/attachments/:attachmentId/download` | `task:read`  | Authorized binary download (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`) |
| `DELETE` | `/api/v1/organizations/:orgId/attachments/:attachmentId`          | `task:write` | Allowed for uploader, `OWNER`, or `PROJECT_MANAGER` (`403 ATTACHMENT_DELETE_FORBIDDEN` otherwise)                                     |

### Validation & Security Controls

- **Zero-dependency MinIO S3 client (`apps/api/src/lib/storage.ts`)**: Signs S3 path-style requests with AWS Signature Version 4 (`AWS4-HMAC-SHA256`) using Node.js built-in `crypto` and `fetch`.
- **MIME allowlist + magic-byte verification**: Accepts only `application/pdf`, `image/png`, `image/jpeg`, `image/webp`, `text/plain`, `text/csv`, `application/json`, `.docx`, and `.xlsx`, verifying file headers/signatures (`%PDF-`, PNG, JPEG, WebP, OOXML `PK\x03\x04`, valid UTF-8 JSON/no NUL bytes) to block disguised executables (`400 MIME_SIGNATURE_MISMATCH`).
- **Size enforcement**: Enforces `1 <= sizeBytes <= ATTACHMENT_MAX_BYTES` (default `10 MiB`, returning `413 PAYLOAD_TOO_LARGE` when exceeded).
- **Cryptographically random storage keys**: Keys follow `org/<organizationId>/tasks/<taskId>/<uuid>-<16-random-bytes-hex>`. User-supplied filenames are sanitized solely for display and `Content-Disposition`, never used as storage paths.
- **Zero credential/bucket leakage**: `AttachmentDto`, error payloads, and activity/outbox metadata never expose `storageKey`, bucket names, endpoints, or storage keys.

### Explicit Attachment Lifecycle & Failure Handling

Because PostgreSQL and MinIO do not share a two-phase commit:

1. **Pre-flight check**: RBAC, MIME/magic-byte/size validation, and task existence in `organizationId` are verified before writing bytes to MinIO.
2. **Pending upload**: Bytes are uploaded to MinIO under a random key. Until PostgreSQL commits, no row exists in `public.attachments`, so partially completed or uncommitted objects are completely inaccessible via the API. If MinIO fails, `503 SERVICE_UNAVAILABLE` is returned with zero database writes.
3. **Atomic metadata finalization + compensating rollback**: A single `withTenantTx` inserts `public.attachments`, `ATTACHMENT_ADDED` in `public.task_activities`, and `attachment.uploaded` in `public.outbox_events`. If the database transaction fails for any reason, a compensating `storage.deleteObject(storageKey)` immediately removes the pending object from MinIO.
4. **Safe deletion**: A single `withTenantTx` deletes the `public.attachments` row, writes `ATTACHMENT_DELETED` activity, and writes `attachment.deleted` to `public.outbox_events`. Only after PostgreSQL commits does the service delete the object from MinIO (preventing dangling metadata or broken downloads).
5. **Orphan reconciliation (`AttachmentService.cleanupOrphanedObjects`)**: Compares MinIO objects under `org/<organizationId>/` against active `public.attachments.storage_key` rows and deletes unreferenced objects older than the configurable grace window (`minAgeMs`, default 5 minutes).

### Local Development (MinIO)

1. Start local infrastructure: `docker compose -f infra/docker/docker-compose.local.yml up -d`
2. Ensure `.env` defines `STORAGE_ENDPOINT=http://127.0.0.1:9000`, `STORAGE_REGION=us-east-1`, `STORAGE_BUCKET=worksphere-attachments`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, and `STORAGE_FORCE_PATH_STYLE=true`.
3. The API automatically initializes `STORAGE_BUCKET` on first upload/list if it does not yet exist. The MinIO web console is available locally at `http://127.0.0.1:9001`.
