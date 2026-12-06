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
