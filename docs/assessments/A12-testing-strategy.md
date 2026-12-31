# Assessment 12 — Testing Strategy, Quality Pyramid & Verification Evidence

## 1. Testing Philosophy

WorkSphere follows a zero-fake, defense-in-depth testing pyramid where database security, multi-tenant RLS, concurrency locks, background workers, HTTP APIs, and Python analytics are verified against **real PostgreSQL 16 and Redis 7 instances** rather than mocked SQL layers. Every suite runs deterministically in CI (`.github/workflows/ci.yml`) with zero skipped or faked assertions.

## 2. Test Layers & Suites

| Layer                       | Location                                          | Runner & Command                                               | Scope & Key Guarantees                                                                                                                                                |
| --------------------------- | ------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static & Schema Quality     | Root + all workspaces                             | `npm run prisma:validate`, `format:check`, `lint`, `typecheck` | Prisma schema integrity, Prettier formatting, ESLint rules, strict TypeScript across all 4 Node workspaces                                                            |
| Database & RLS Security     | `tests/integration/`                              | `npm run test:integration:db` (in Docker)                      | 6-role privilege boundaries, `FORCE RLS` cross-tenant denial, 8 `SECURITY DEFINER` functions, append-only triggers, backup and restore, release scripts (`109` tests) |
| Core API Unit & Integration | `apps/api/tests/`                                 | `npm run test -w @worksphere/api`                              | Auth/JWT/refresh-token reuse detection, CSRF origin checks, 5-role RBAC, optimistic concurrency (`409`), MinIO, workflows, webhooks, metrics (`64+` tests)            |
| Worker & Outbox Reliability | `apps/worker/tests/`                              | `npm run test -w @worksphere/worker`                           | Outbox relay `SKIP LOCKED`, exponential backoff, BullMQ consumers, `SAVEPOINT` notification idempotency, SSRF guard, overdue scanner, removed members (`40` tests)    |
| Frontend Component / RTL    | `apps/web/tests/`                                 | `npm run test -w @worksphere/web`                              | Login validation, 5-role RBAC sidebar, 409 conflict banner, API client refresh, FastAPI analytics loading/empty/error states (`13` tests)                             |
| Playwright E2E (Chromium)   | `apps/web/e2e/worksphere.spec.ts`                 | `npm run test:e2e -w @worksphere/web`                          | Live full-stack browser journeys across Auth, RBAC, Projects, Tasks (`409`), Collaboration/MinIO, Workflows, Webhooks, Analytics, Reliability (`16` tests)            |
| Python Processor Unit       | `packages/python-processor/tests/`                | `pytest packages/python-processor/tests`                       | Streaming CSV/JSONL parsing, productivity & overdue metrics, Pydantic validation, bounded-memory `tracemalloc` check (`8` tests)                                      |
| Python Analytics API        | `apps/analytics/tests/`                           | `pytest apps/analytics/tests`                                  | FastAPI endpoints, `/health`, `/ready`, `/metrics`, constant-time service-token auth, tenant-scoped analytics responses (`13+` tests)                                 |
| Container & Security Scans  | Dockerfiles, `package-lock.json`, repository tree | `npm audit`, `pip-audit`, secret scan, Hadolint, Buildx        | Dependency CVEs (`high`/`critical`), zero leaked secrets, Dockerfile best practices, reproducible multi-stage builds                                                  |

## 3. High-Risk Invariants Explicitly Tested (159+ Deduplicated Automated Tests)

1. **Cross-Tenant Isolation (`FORCE RLS`):**
   - Verifies that `worksphere_app` without `SET LOCAL app.current_org_id` sees `0` tenant rows.
   - Verifies that setting `app.current_org_id` to Org A returns `0` rows from Org B and rejects cross-tenant `INSERT`/`UPDATE`/`DELETE` at the PostgreSQL layer.
   - Verifies that API requests with valid Org A membership targeting an Org B `:orgId` or resource ID return `403 ORGANIZATION_ACCESS_DENIED` or `404` without leaking existence.
2. **Optimistic Concurrency (`tasks.version`):**
   - Fires concurrent `PATCH /api/v1/organizations/:orgId/tasks/:taskId` requests with the same `version`.
   - Asserts exactly one succeeds (`200`, `version + 1`, 1 `task_activities` row, 1 `outbox_events` row) and the concurrent loser fails with `409 VERSION_CONFLICT` (`expectedVersion` vs `currentVersion`) with zero side effects.
3. **Refresh Token Rotation & Reuse Detection:**
   - Replaying a previously rotated refresh token revokes the entire `token_family_id`, writes `AUTH_REFRESH_TOKEN_REUSE_DETECTED` to `public.platform_audit_logs`, clears the cookie, and returns `401 REFRESH_TOKEN_REUSE_DETECTED`.
4. **Concurrent Last-Owner Protection:**
   - Simultaneous demotion/removal of the final active `OWNER` serializes via `FOR UPDATE OF m` and rejects the losing operation with `409 LAST_OWNER_PROTECTED`.
5. **At-Least-Once Idempotency & Replay Safety:**
   - Re-delivering identical BullMQ domain events or workflow triggers produces zero duplicate `notifications`, `notification_deliveries`, or `workflow_executions` rows (`SAVEPOINT` + `ON CONFLICT DO NOTHING` + `pg_advisory_xact_lock`).
6. **Outbound Webhook Security:**
   - Verifies AES-256-GCM envelope encryption/rotation/re-encryption, HMAC-SHA256 `X-WorkSphere-Signature` generation, and SSRF blocking of loopback, RFC 1918 private ranges, cloud metadata (`169.254.169.254`), IPv4-mapped IPv6, and `3xx` redirects.

## 4. Test Isolation & Determinism

- Integration tests use separate containers, ports and volumes, and only the checked `.env.test`. See [Integration tests](../testing/integration-tests.md).
- All PostgreSQL integration suites run `--runInBand` against live PostgreSQL 16 using unique per-test organization/user fixtures so parallel or repeated runs never collide.
- Email tests use `EMAIL_PROVIDER=memory` (`MemoryMailer`) or the test Mailpit (`127.0.0.1:1026`) — zero paid third-party API calls.
- Attachment tests run against the test MinIO (`127.0.0.1:9002`) with deterministic cleanup.

## 5. Verification Commands

```bash
# Full local verification sequence
npm run prisma:validate
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run test:integration:db
npm run test -w @worksphere/worker
npm run test -w @worksphere/api
ruff check packages/python-processor apps/analytics
pytest packages/python-processor/tests apps/analytics/tests
```
