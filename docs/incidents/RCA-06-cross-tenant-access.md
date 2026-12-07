# RCA-06 — Attempted Cross-Tenant Access & Token Theft Containment

## 1. Incident Summary

- **Scenario:** Handbook Scenario 6 — Attempted Cross-Tenant Access or Refresh Token Theft (`DRILL-06`).
- **Severity:** SEV-1 (Security incident — blocked by defense-in-depth; zero cross-tenant data exposure).
- **Affected Components:** Express Tenant Middleware (`requireTenantContext`), Auth Refresh Rotation (`apps/api/src/modules/auth/`), PostgreSQL 16 `FORCE ROW LEVEL SECURITY` (`worksphere_app`), Audit Trails (`public.audit_logs`, `public.platform_audit_logs`).
- **Summary:** An authenticated actor from Organization Alpha attempts to read or mutate Organization Beta resources (or replays a stolen rotated refresh token). Both application-layer membership checks and PostgreSQL `FORCE ROW LEVEL SECURITY` fail closed, returning `0` cross-tenant rows and recording immutable audit evidence.

## 2. Reproduction Steps

Execute the non-destructive drill harness:

```bash
node infra/deploy/drills/run-incident-drills.mjs
```

Specifically, `DRILL-06` inside [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) connects directly as the application role `worksphere_app` (`NOBYPASSRLS`):

1. Sets `SET LOCAL app.current_org_id` to Acme Alpha (`20000000-0000-4000-8000-000000000001`), verifies Alpha's own tasks are readable (`>= 1`), and proves querying Globex Beta (`20000000-0000-4000-8000-000000000002`) returns `0` rows.
2. Opens a fresh transaction with `app.current_org_id` unset and proves `SELECT COUNT(*) FROM public.tasks` fails closed (`0` rows).

## 3. Detection Signals

- **Structured Logs (Pino):** Spikes in HTTP `403 ORGANIZATION_ACCESS_DENIED`, `401 REFRESH_TOKEN_REUSE_DETECTED`, or `403 CORS_ORIGIN_DENIED` correlated by `requestId`, `userId`, and client IP.
- **Platform & Tenant Audit Trails:** `GET /api/v1/platform/audit-logs` (`worksphere_platform_auditor` read-only pool) logs `AUTH_REFRESH_TOKEN_REUSE_DETECTED` and cross-tenant denial events; `GET /api/v1/organizations/:orgId/audit-logs` exposes tenant-scoped security events to `OWNER` / `AUDITOR`.
- **Health Endpoints:** `GET /health` and `GET /ready` remain `200 OK`; security enforcement does not impact legitimate tenants.

## 4. Root Cause Analysis

1. **Direct Cause:** Malicious or misconfigured client supplies another tenant's `orgId` or resource UUID in API requests, or replays an exfiltrated refresh token after legitimate rotation.
2. **Defense-in-Depth Evaluation:** Even under a hypothetical API route authorization bug, PostgreSQL `FORCE ROW LEVEL SECURITY` on all tenant-owned tables combined with `worksphere_app` (`NOBYPASSRLS`) and composite tenant foreign keys (`(organization_id, id)`) structurally prevents cross-tenant reads or writes.

## 5. Recovery Procedure

1. Query `GET /api/v1/platform/audit-logs` as a live-verified `PLATFORM_ADMIN` to enumerate affected `userId`s, IPs, `token_family_id`s, and `request_id` trails.
2. Query tenant-scoped `GET /api/v1/organizations/:orgId/audit-logs` as `OWNER` or `AUDITOR` to confirm zero unauthorized mutations occurred.
3. Disable compromised user accounts (`users.is_active = false`) and confirm all active `refresh_tokens` in the affected family are revoked (automatically triggered on reuse detection).
4. If secret compromise is suspected, rotate `JWT_ACCESS_SECRET` and `WEBHOOK_ENCRYPTION_KEYS` (incrementing `WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION` and invoking the `/reencrypt` workflow) and force re-authentication.

## 6. Regression Test Reference

- [`tests/integration/db-security.integration.test.ts`](../../tests/integration/db-security.integration.test.ts) — Live PostgreSQL `FORCE RLS` penetration suite verifying cross-tenant read/write denial, fail-closed unset context, and role separation (`npm run test:db`).
- [`apps/api/tests/integration/org-rbac.integration.test.ts`](../../apps/api/tests/integration/org-rbac.integration.test.ts) — Verifies `403 ORGANIZATION_ACCESS_DENIED` and RBAC enforcement across all organization roles.
- [`apps/api/tests/integration/auth.integration.test.ts`](../../apps/api/tests/integration/auth.integration.test.ts) — Verifies refresh token rotation, reuse detection (`401 REFRESH_TOKEN_REUSE_DETECTED`), and family revocation.

## 7. Recurrence Prevention Controls

- **PostgreSQL `FORCE ROW LEVEL SECURITY`:** Enabled on all tenant tables with `worksphere_app` configured as `NOBYPASSRLS` and fail-closed policies when `app.current_org_id` is unset.
- **Live Membership Verification:** `requireTenantContext` validates active `public.memberships` under `withUserTx(req.user.id)` before setting transaction-local `app.current_org_id`.
- **Composite Tenant Foreign Keys:** Structural database constraints prevent cross-tenant linking of projects, tasks, milestones, comments, or assignees.
- **Refresh Token Family Revocation:** Any replay of a rotated refresh token immediately revokes the entire `token_family_id` and writes an immutable `platform_audit_logs` record.
