# A08 — Third-Party Integrations & Sandbox Billing Architecture

## 1. Overview

WorkSphere integrates with external systems using **zero paid third-party services** in local/test environments while enforcing production-grade security controls across all integration boundaries:

1. **Inbound Sandbox Billing Webhooks** (`/api/v1/webhooks/billing/sandbox`) — simulates SaaS subscription lifecycle events (`subscription.upgraded`, `subscription.downgraded`, `subscription.canceled`) with full HMAC-SHA256 verification, replay-window enforcement, database-backed idempotency, FORCE RLS tenant isolation, and immutable audit logging.
2. **Tenant-Scoped Subscription & Checkout Intent API** (`/api/v1/organizations/:orgId/billing/subscription`, `/checkout-intent`) — exposes current `planTier` and recent inbound `public.webhook_events` to authorized organization members (`org:read`) and allows `OWNER` users (`org:update`) to initiate sandbox plan-change intents.
3. **Outbound Webhooks** (`/api/v1/organizations/:orgId/webhooks`) — SSRF-hardened outbound delivery with AES-256-GCM keyring-encrypted signing secrets and replay support.
4. **Transactional Email & Object Storage** — local Mailpit/SMTP (`EMAIL_PROVIDER`) and S3-compatible MinIO (`STORAGE_ENDPOINT`) abstractions with zero vendor lock-in.

## 2. Inbound Billing Webhook Security Model

### 2.1 Signature Verification (`X-WorkSphere-Billing-Signature`)

Every inbound request to `POST /api/v1/webhooks/billing/sandbox` must carry:

```text
X-WorkSphere-Billing-Signature: t=<unix_epoch_seconds>,v1=<64_char_hex_hmac_sha256>
```

Verification steps (`apps/api/src/modules/billing/billing.service.ts`):

1. **Secret Sourcing**: Reads `WEBHOOK_SIGNING_SECRET` from environment configuration (never hardcoded; fails closed with `503 ServiceUnavailableError` if unconfigured).
2. **Replay Protection**: Rejects timestamps outside `±300 seconds` of server time with `401 WEBHOOK_SIGNATURE_EXPIRED`.
3. **Constant-Time Verification**: Computes `HMAC-SHA256(secret, "${t}.${rawPayload}")` and compares decoded buffers with `crypto.timingSafeEqual`. Invalid/missing signatures return `401`.
4. **Strict Schema Validation**: Validates payload via Zod (`sandboxBillingWebhookBodySchema.strict()`): `eventId`, `type`, `organizationId` (UUID), `planTier` (`FREE | PRO | ENTERPRISE`), and `timestamp`.

### 2.2 Idempotency & State Machine (`public.webhook_events`)

- Uses `INSERT INTO public.webhook_events (...) ON CONFLICT (provider, external_event_id) DO NOTHING RETURNING id`.
- Duplicate deliveries return HTTP `200` with `{ duplicate: true, processed: false }` without re-mutating `public.organizations.plan_tier` or writing duplicate audit entries.
- State transitions strictly obey PostgreSQL trigger `trg_webhook_events_transition` (`RECEIVED -> PROCESSED | FAILED`) and column-level `GRANT UPDATE (status, processed_at, error_message)`.

### 2.3 PostgreSQL FORCE RLS Compliance

- All queries execute inside `dbPools.appDb.withTransaction({ organizationId })` using the unprivileged `worksphere_app` role (`NOSUPERUSER`, `NOBYPASSRLS`).
- Because `public.organizations` enforces `organizations_update_scoped` (`id = app.current_org_id AND private.is_org_owner(id, app.current_user_id)`), the service resolves an existing `OWNER` membership for the verified `organizationId` inside the transaction and sets transaction-local `app.current_user_id` via `pg_catalog.set_config(..., true)` before updating `plan_tier`.
- Every successful plan change appends an immutable `BILLING_PLAN_UPDATED` record to `public.audit_logs` with `correlation_id = req.requestId`.

## 3. Verification

Verified in `apps/api/tests/integration/realtime-billing-docs.integration.test.ts`:

- Missing/invalid/expired HMAC signatures return `401`.
- Valid signed `subscription.upgraded` event updates `organizations.plan_tier`, inserts and transitions `public.webhook_events` to `PROCESSED`, and logs `BILLING_PLAN_UPDATED`.
- Duplicate delivery of the same `eventId` returns `200` idempotently (`duplicate: true, processed: false`) without double-processing.
- `GET /api/v1/organizations/:orgId/billing/subscription` returns the updated `planTier` and recent `webhook_events` for authorized members and denies cross-tenant callers with `403`.
