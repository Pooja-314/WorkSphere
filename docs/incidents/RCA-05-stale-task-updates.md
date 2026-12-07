# RCA-05 — Stale Task Updates & Optimistic Concurrency Conflict (HTTP 409)

## 1. Incident Summary

- **Scenario:** Handbook Scenario 5 — Stale Task Updates / Capstone Optimistic Concurrency Challenge (`DRILL-05`).
- **Severity:** SEV-4 (Expected concurrency control rejection; zero silent data overwrite).
- **Affected Components:** Express Core API Task Service (`apps/api/src/modules/tasks/`), PostgreSQL (`public.tasks`, `public.task_activities`, `public.outbox_events`), Next.js Web Conflict Banner (`apps/web`).
- **Summary:** Two users or automated clients concurrently attempt to update the same task from the same stale version (`version = N`). PostgreSQL's atomic version-checked `UPDATE` allows exactly one writer to win (`version = N + 1`) and rejects the stale writer with HTTP `409 VERSION_CONFLICT`, preserving complete activity history with zero lost updates.

## 2. Reproduction Steps

Execute the non-destructive drill harness:

```bash
node infra/deploy/drills/run-incident-drills.mjs
```

Specifically, `DRILL-05` inside [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) runs inside a rolled-back `worksphere_app` transaction scoped to Acme Alpha: inserts a temporary `[DRILL-STALE-...]` task at `version = 1`, executes Writer A's version-checked update (`WHERE organization_id = $1 AND id = $2 AND version = 1` -> succeeds at `version = 2`, `status = 'IN_PROGRESS'`) plus one `task_activities` row, then executes Writer B's stale update (`expectedVersion = 1` -> matches `0` rows -> `409 VERSION_CONFLICT` with `expectedVersion: 1, currentVersion: 2`), verifies zero silent overwrite and preserved activity count (`1`), and rolls back cleanly.

## 3. Detection Signals

- **API Telemetry & Logs (Pino):** Structured HTTP `409` responses with error code `VERSION_CONFLICT` and payload details `[{ "expectedVersion": N, "currentVersion": N+1 }]`.
- **Frontend UI Signal:** Next.js `ConflictBanner` renders an actionable conflict warning displaying the stale vs. latest version and prompting the user to refresh and re-apply changes.
- **Database Integrity Check:** `public.task_activities` contains strictly monotonically increasing `task_version` entries with zero phantom rows from rejected requests.

## 4. Root Cause Analysis

1. **Direct Cause:** Concurrent edits from multiple browser tabs, collaborators, or automated workflow rules submit `PATCH /api/v1/organizations/:orgId/tasks/:taskId` carrying an outdated `version` integer.
2. **Architectural Enforcement:** Relying on read-then-write in application memory would cause lost updates. WorkSphere pushes concurrency control into PostgreSQL via `UPDATE public.tasks SET ..., version = version + 1 WHERE organization_id = $1 AND id = $2 AND version = $3 RETURNING *`.

## 5. Recovery Procedure

1. **Client Resolution:** The client catches HTTP `409 VERSION_CONFLICT`, fetches the latest task state (`GET /api/v1/organizations/:orgId/tasks/:taskId`), merges intended changes onto the latest `version`, and re-submits `PATCH`.
2. **Operator Triage (if spike occurs):** Inspect Pino logs by `taskId` and `requestId` to determine whether an automated workflow rule or external integration is racing human editors; throttle or serialize automation clients if needed.
3. **Verification:** Confirm `public.tasks.version` matches the highest `task_version` in `public.task_activities` and that corresponding `public.outbox_events` (`task.updated:<taskId>:v<N>`) exist for committed versions only.

## 6. Regression Test Reference

- [`apps/api/tests/integration/tasks-concurrency-outbox.integration.test.ts`](../../apps/api/tests/integration/tasks-concurrency-outbox.integration.test.ts) — Proves concurrent `Promise.all` task `PATCH` requests yield exactly one `200 OK` (`version = 2`) and one `409 VERSION_CONFLICT`, with one activity row and one outbox row.
- [`apps/web/tests/conflictBanner.test.tsx`](../../apps/web/tests/conflictBanner.test.tsx) — Verifies the frontend conflict banner surfaces `409 VERSION_CONFLICT` and guides user refresh/merge.

## 7. Recurrence Prevention Controls

- **Mandatory Optimistic Lock Column:** `public.tasks.version` is required on every task update schema (`task.schemas.ts`) and checked atomically in SQL.
- **Transactional Rollback on Conflict:** Losing requests execute zero `task_activities` or `outbox_events` inserts and roll back cleanly before returning `409 VERSION_CONFLICT`.
- **Real-Time UI Freshness:** Server-Sent Events (`/api/v1/organizations/:orgId/realtime/stream`) notify active clients of task updates to minimize stale edit windows.
