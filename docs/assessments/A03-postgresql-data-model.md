# Assessment 03 — PostgreSQL Data Model, Multi-Tenant Isolation & Security Architecture

## 1. Overview

WorkSphere uses **PostgreSQL 16** as its sole transactional system of record, managed via Prisma (`prisma/schema.prisma`) and 5 ordered SQL migrations under `prisma/migrations/`. The schema comprises **23 application tables** across global identity, organization/RBAC, project/task execution, workflow automation, notifications, transactional outbox, outbound/inbound webhooks, and immutable audit logging — hardened by a **6-role PostgreSQL privilege model**, **`FORCE ROW LEVEL SECURITY`**, composite tenant-scoped foreign keys, append-only triggers, and **8 audited `SECURITY DEFINER` functions**.

## 2. Schema Inventory (23 Tables)

| Domain               | Tables                                                                          | Tenant Isolation Mechanism                                                            |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Identity & Auth      | `users`, `refresh_tokens`, `invitations`                                        | `FORCE RLS` scoped by `app.current_user_id` / `app.current_org_id` + `private.auth_*` |
| Tenant & RBAC        | `organizations`, `memberships`, `teams`, `team_members`                         | `FORCE RLS` + composite FKs `(organization_id, user_id)`                              |
| Work Execution       | `projects`, `milestones`, `tasks`, `comments`, `attachments`, `task_activities` | `FORCE RLS` + composite FKs `(organization_id, project_id, ...)` + `tasks.version`    |
| Workflow Automation  | `workflow_rules`, `workflow_executions`                                         | `FORCE RLS` + state transition trigger `trg_workflow_executions_transition`           |
| Notifications        | `notifications`, `notification_deliveries`                                      | `FORCE RLS` + `UNIQUE (organization_id, idempotency_key)`                             |
| Outbox & Webhooks    | `outbox_events`, `webhook_events`, `webhook_endpoints`, `webhook_deliveries`    | `FORCE RLS` + `trg_outbox_events_transition` + `trg_webhook_deliveries_transition`    |
| Immutable Audit Logs | `audit_logs`, `platform_audit_logs`                                             | `REVOKE UPDATE, DELETE` + append-only triggers; `platform_audit_logs` isolated reader |

## 3. Ordered Migrations (8 Migrations)

1. `202612050001_init_schema`: Creates all core enums, tables, composite tenant foreign keys, unique constraints, and B-tree/partial indexes.
2. `202612050002_enable_rls_and_functions`: Creates the `private` schema, enables `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, defines tenant/user RLS policies, installs append-only and state-machine triggers, and creates the initial 6 `private.*` `SECURITY DEFINER` functions.
3. `202612060001_fix_invitations_select_rls_for_acceptance`: Refines `public.invitations` `SELECT` RLS so authenticated invitees can read and accept their own email-matched invitation without leaking `token_hash`.
4. `202612060002_add_outbox_pending_org_discovery`: Adds `private.outbox_list_pending_org_ids(INT, INT)` with column-level `SELECT (organization_id, status, attempts, created_at)` only on `public.outbox_events` so the worker discovers tenants with pending outbox events without reading payloads.
5. `202612060003_add_outbound_webhooks_and_overdue_discovery`: Adds `public.webhook_endpoints`, `public.webhook_deliveries`, `private.enforce_webhook_delivery_transition()`, and `private.tasks_list_overdue_org_ids(INT)` with column-level `SELECT (organization_id, status, due_date)` on `public.tasks`.
6. `202612240001_allow_removing_members_with_history`: Points comment authors and file uploaders at `users`, so members with history can be removed.
7. `202612250001_record_who_authorized_webhooks`: Adds `authorized_by_id` to `webhook_endpoints` and `workflow_rules`, fills it from the audit log where one author is certain, and pauses the other webhooks.
8. `202612250002_protect_migration_history`: Leaves `worksphere_admin` as the only role with rights on Prisma's `_prisma_migrations` table.

## 4. Six-Role PostgreSQL Privilege Architecture

Initialized once on empty volume by `infra/docker/postgres/01-init-roles.sh` and finalized post-migration by `infra/docker/postgres/02-apply-definer-ownership.sql`:

| PostgreSQL Role               | Login | `BYPASSRLS` | Purpose & Least-Privilege Scope                                                                   |
| ----------------------------- | ----- | ----------- | ------------------------------------------------------------------------------------------------- |
| `worksphere_bootstrap`        | Yes   | Superuser   | Initial empty-volume role creation and post-migration ownership script only; rejected at runtime  |
| `worksphere_admin`            | Yes   | No          | Owner of database, `public`, and `private` schemas; used strictly by `prisma migrate deploy`      |
| `worksphere_app`              | Yes   | No          | Runtime API & worker role; subject to `FORCE RLS`; zero access to `private.auth_*`                |
| `worksphere_authenticator`    | Yes   | No          | Pre-auth lookups only (`CONNECT` only, zero `USAGE` on `public`, `EXECUTE` on 3 `private.auth_*`) |
| `worksphere_auth_definer`     | No    | Yes         | `NOLOGIN` owner of the 8 audited read-only `private.*` `SECURITY DEFINER` functions               |
| `worksphere_platform_auditor` | Yes   | No          | Read-only `SELECT` on `public.platform_audit_logs` for live-verified `PLATFORM_ADMIN`             |

## 5. Eight Audited `SECURITY DEFINER` Functions (`private.*`)

All 8 functions are owned by `worksphere_auth_definer`, set `SET search_path = pg_catalog`, revoke `PUBLIC` `EXECUTE`, and are verified by fail-fast assertions in `02-apply-definer-ownership.sql`:

| Function                                                              | Granted Caller             | Purpose                                                             |
| --------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------- |
| `private.auth_find_user_by_email(TEXT)`                               | `worksphere_authenticator` | Pre-auth credential lookup by email                                 |
| `private.auth_find_refresh_token(TEXT)`                               | `worksphere_authenticator` | Refresh-token hash lookup prior to rotation/reuse detection         |
| `private.auth_find_invitation_by_token(TEXT)`                         | `worksphere_authenticator` | Invitation hash lookup prior to email verification and acceptance   |
| `private.is_org_owner(UUID, UUID)`                                    | `worksphere_app`           | Non-recursive boolean RLS helper verifying `OWNER` membership       |
| `private.org_has_any_member(UUID)`                                    | `worksphere_app`           | Bootstrap check allowing initial owner membership on org creation   |
| `private.has_valid_invitation(UUID, UUID, public."OrganizationRole")` | `worksphere_app`           | Validates matching active invitation during membership insertion    |
| `private.outbox_list_pending_org_ids(INT, INT)`                       | `worksphere_app`           | Returns distinct `organization_id` UUIDs with pending outbox events |
| `private.tasks_list_overdue_org_ids(INT)`                             | `worksphere_app`           | Returns distinct `organization_id` UUIDs with overdue open tasks    |

## 6. Relational Integrity, Concurrency & Immutability Guarantees

- **Composite Tenant Foreign Keys:** Child tables reference parents via composite keys including `organization_id` (for example `(organization_id, project_id)` on `tasks` and `(organization_id, user_id)` on `tasks.assignee_id -> memberships`), making cross-tenant references structurally impossible even if application code has a bug.
- **Optimistic Concurrency Control:** `public.tasks.version` increments atomically via `WHERE organization_id = $1 AND id = $2 AND version = $3 RETURNING ...`. Concurrent stale writes match `0` rows and return `409 VERSION_CONFLICT` with zero activity or outbox side effects.
- **State Machine Triggers:** `trg_outbox_events_transition` prevents `PUBLISHED -> PENDING|FAILED`; `trg_workflow_executions_transition` enforces `PENDING -> RUNNING -> SUCCEEDED|FAILED`; `trg_webhook_deliveries_transition` enforces valid outbound webhook delivery transitions.
- **Append-Only Audit & Activity Tables:** `public.audit_logs`, `public.platform_audit_logs`, and `public.task_activities` revoke `UPDATE` and `DELETE` from `worksphere_app` and enforce immutability via PostgreSQL triggers.

## 7. Verification Evidence

```bash
npm run prisma:validate
npx prisma migrate deploy
psql -v ON_ERROR_STOP=1 -f infra/docker/postgres/02-apply-definer-ownership.sql
npm run test:db
```

`npm run test:db` (`tests/db/`) verifies cross-tenant `SELECT`/`INSERT`/`UPDATE`/`DELETE` isolation under `FORCE RLS`, role privilege boundaries, `SECURITY DEFINER` ownership, append-only audit enforcement, and composite foreign key constraints against live PostgreSQL 16.
