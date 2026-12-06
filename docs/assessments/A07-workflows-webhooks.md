# A07 — Workflow Automation Engine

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

User-defined conditions are validated strictly via Zod and evaluated by [workflow.evaluator.ts](file:///c:/Users/LENOVO/OneDrive/Desktop/WorkSphere/apps/worker/src/workflows/workflow.evaluator.ts) with **zero `eval`, zero arbitrary JS, and zero dynamic expressions**:

- `match`: `'ALL'` or `'ANY'`
- `rules`: up to 10 structured items using allowlisted fields (`status`, `priority`, `projectId`, `assigneeId`, `newStatus`, `previousStatus`) and allowlisted operators (`eq`, `neq`, `in`, `is_null`, `is_not_null`).
- Malformed or unexpected stored condition objects fail closed (`false`).

## 4. Event Triggers, Actions & Loop Prevention

- **Trigger Mapping:** `task.created → TASK_CREATED`, `task.status_changed → TASK_STATUS_CHANGED`, `task.overdue → TASK_OVERDUE`.
- **Queue Isolation:** `WorkerQueues.publishDomainEvent` fans out workflow-triggering events to the dedicated `workflows` BullMQ queue (`wf_<sha256(idempotencyKey)>`), isolating workflow retries/failures from notification consumers.
- **Actions:**
  - `ASSIGN_USER`: Verifies active same-org membership, atomically updates `tasks.assignee_id` (and optional `status`), increments `tasks.version`, and writes `WORKFLOW_ACTION_APPLIED` in `task_activities`.
  - `SEND_NOTIFICATION`: Creates an idempotent `IN_APP` notification (`wf_notif:<ruleId>:<triggerEventId>:<userId>`) and, when `sendEmail: true`, reserves an idempotent `EMAIL` delivery (`wf_email:<ruleId>:<triggerEventId>:<userId>`) and delivers via local Mailpit (`127.0.0.1:1025`).
  - `DISPATCH_WEBHOOK`: Validates URL safety (blocking cloud metadata SSRF) and records deterministic execution telemetry.
- **Recursive Loop Prevention:**
  1. Workflow-initiated task updates do **not** emit cascading outbox trigger events.
  2. `WorkflowProcessor` explicitly skips any event carrying `payload.source === 'workflow'` (`SKIPPED_LOOP_GUARD`).
  3. Maximum active rules evaluated per event is capped at `MAX_RULES_PER_EVENT = 20`.

## 5. Idempotency & Execution State Tracking

- Every rule execution acquires a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended('wf_exec:<orgId>:<ruleId>:<triggerEventId>', 0))`) inside `withTenantTx(organizationId)`.
- Existing `SUCCEEDED` or `RUNNING` executions for `(orgId, ruleId, triggerEventId)` return `DUPLICATE` immediately, preventing concurrent or replayed jobs from duplicating task mutations, notifications, or emails.
- Execution transitions strictly follow `trg_workflow_executions_transition`: `PENDING → RUNNING → SUCCEEDED | FAILED`.
