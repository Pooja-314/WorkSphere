# RCA-04 — External Email Provider Failure (SMTP / Resend)

## 1. Incident Summary

- **Scenario:** Handbook Scenario 4 — External Email Provider Failure (`DRILL-04`).
- **Severity:** SEV-3 (Outbound emails delayed/failed; core API mutations and in-app notifications unaffected).
- **Affected Components:** Express API Mailer (`apps/api/src/lib/mailer.ts`), Worker Workflow Mailer (`apps/worker/src/workflows/workflow.mailer.ts`), Mailpit / SMTP / Resend external provider.
- **Summary:** When the configured SMTP relay or external email provider refuses connections, times out, or returns 5xx errors, email delivery fails cleanly with bounded timeouts and sanitized error capture while leaving core transactional mutations and in-app notifications completely intact.

## 2. Reproduction Steps

Execute the non-destructive drill harness:

```bash
node infra/deploy/drills/run-incident-drills.mjs
```

Specifically, `DRILL-04` inside [`infra/deploy/drills/run-incident-drills.mjs`](../../infra/deploy/drills/run-incident-drills.mjs) allocates an ephemeral loopback TCP port, closes it immediately so it deterministically refuses connections, attempts an SMTP connection with a bounded timeout (`1500ms`), and verifies safe `ECONNREFUSED` capture with zero unhandled exceptions and zero credential leakage.

## 3. Detection Signals

- **Database Telemetry:** Tenant-scoped query `SELECT id, status, attempts, last_error FROM public.notification_deliveries WHERE channel = 'EMAIL' AND status IN ('FAILED', 'DEAD_LETTER')` reveals failed email deliveries.
- **Structured Logs (Pino):** API invitation routes or Worker workflow `SEND_NOTIFICATION` (`sendEmail: true`) jobs log bounded SMTP timeout or connection refusal errors without printing `SMTP_PASS` or `RESEND_API_KEY`.
- **Health & Queues:** `GET /health` and `GET /ready` remain `200 OK`; BullMQ `dead-letter` queue accumulates exhausted email jobs after exponential retry attempts.

## 4. Root Cause Analysis

1. **Direct Cause:** Downstream SMTP server (`Mailpit` or external relay) is unreachable, rate-limiting requests, or rejecting connections due to transient network/provider outage or expired credentials.
2. **Blast-Radius Containment:** Because `LocalSmtpMailer` enforces a strict socket timeout (`5_000ms`) and in-app notifications are persisted independently of external email dispatch, external email outages cannot hang API worker threads or roll back task/invitation state.

## 5. Recovery Procedure

1. Verify SMTP/Mailpit container health (`docker compose ps mailpit`) or external provider status page and validate credentials out-of-band (never logging secrets).
2. Confirm interactive API endpoints (`POST /api/v1/organizations/:orgId/tasks`, in-app notifications) remain healthy via `GET /ready`.
3. Restore SMTP connectivity or update `EMAIL_PROVIDER` / `SMTP_HOST` / `SMTP_PORT` configuration and restart affected services.
4. Re-enqueue failed `EMAIL` delivery jobs from `notification_deliveries` / BullMQ `dead-letter` queue; composite `idempotency_key` (`wf_email:<ruleId>:<triggerEventId>:<userId>`) guarantees recipients who already received an email are never emailed twice.

## 6. Regression Test Reference

- [`apps/api/tests/integration/invitations-audit.integration.test.ts`](../../apps/api/tests/integration/invitations-audit.integration.test.ts) — Verifies invitation creation, mailer abstraction (`MemoryMailer`), and audit trail durability.
- [`apps/worker/tests/integration/workflow-engine.integration.test.ts`](../../apps/worker/tests/integration/workflow-engine.integration.test.ts) — Verifies workflow `SEND_NOTIFICATION` execution, email delivery tracking, and idempotency.

## 7. Recurrence Prevention Controls

- **Bounded Socket Timeouts:** `LocalSmtpMailer` enforces a hard `5_000ms` socket timeout and cleans up sockets immediately on error/timeout.
- **Decoupled Persistence:** In-app `notifications` and core domain mutations commit independently of external email availability.
- **Idempotent Retries:** `notification_deliveries(organization_id, idempotency_key)` prevents duplicate outbound emails during provider recovery and replay.
- **Secret Hygiene:** Error sanitizers redact credentials and never echo `SMTP_PASS` or provider API keys into Pino logs or database `last_error` fields.
