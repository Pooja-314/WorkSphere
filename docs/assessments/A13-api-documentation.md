# A13 — API Documentation, OpenAPI 3.1 Contract & Postman Collection

## 1. Deliverables

1. **OpenAPI 3.1.0 Specification**: [`docs/openapi/worksphere-api.openapi.yaml`](../openapi/worksphere-api.openapi.yaml)
2. **Interactive API Docs & Spec Server**: `apps/api/src/modules/docs/docs.routes.ts`
   - `GET /api/v1/openapi.yaml` — serves the canonical OpenAPI 3.1.0 YAML document (`application/yaml; charset=utf-8`).
   - `GET /api/v1/docs` — serves a self-contained Swagger UI HTML page configured to load `/api/v1/openapi.yaml`.
3. **Postman v2.1 Collection**: [`docs/postman/worksphere.postman_collection.json`](../postman/worksphere.postman_collection.json)

## 2. API Coverage

The OpenAPI 3.1.0 specification documents all 17 WorkSphere API domains:

- **Health**: `/health`, `/ready`
- **Documentation**: `/api/v1/openapi.yaml`, `/api/v1/docs`
- **Auth**: `/register`, `/login`, `/refresh`, `/logout`, `/logout-all`, `/me`
- **Organizations & Memberships**: CRUD, `/switch`, `/members`, `/leave`
- **Invitations**: tenant-scoped create/list/revoke + `/api/v1/invitations/validate` & `/accept`
- **Teams**: CRUD + team member management
- **Projects & Milestones**: CRUD + project-scoped milestones
- **Tasks & Activities**: CRUD, optimistic concurrency (`expectedVersion`), immutable activity timeline
- **Comments & Attachments**: task comments, raw binary uploads (`X-File-Name`), download streaming
- **Notifications**: per-user list, unread count, mark-read, read-all, delete
- **Workflows**: automation rules CRUD + execution history
- **Outbound Webhooks**: endpoint CRUD, secret rotation, keyring re-encryption, delivery history & replay
- **Real-Time SSE (A07)**: `GET /api/v1/organizations/{orgId}/events/stream`
- **Sandbox Billing (A08)**: `POST /api/v1/webhooks/billing/sandbox`, `GET /api/v1/organizations/{orgId}/billing/subscription`, `POST /api/v1/organizations/{orgId}/billing/checkout-intent`
- **Audit Logs**: tenant audit logs (`OWNER`/`AUDITOR`) and platform audit logs (`isPlatformAdmin`)

## 3. Security & Contract Conventions Documented

- **Security Schemes**:
  - `BearerAuth` (HS256 JWT access token)
  - `RefreshCookieAuth` (`ws_refresh_token` signed `HttpOnly` cookie)
  - `BillingWebhookSignature` (`X-WorkSphere-Billing-Signature: t=<unix>,v1=<hex>`)
- **Standardized Error & Validation Envelopes**: `ErrorResponse` and `ValidationErrorResponse` with `requestId` correlation.
- **Pagination & Rate-Limit Headers**: `limit`/`offset` pagination metadata, `X-Request-Id`, and `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`.
- **Scoped CSP Relaxation**: Global Helmet policy maintains strict `default-src 'none'`; only `GET /api/v1/docs` relaxes CSP specifically for Swagger UI assets while retaining `frame-ancestors 'none'` and `object-src 'none'`.

## 4. Postman Workflow

Import `docs/postman/worksphere.postman_collection.json` into Postman:

1. Ensure `baseUrl` points to `http://localhost:4000`.
2. Execute **Auth → Login** — the test script automatically captures `accessToken` into collection variables.
3. Execute **Teams, Projects & Tasks → Create Project** and **Create Task** — test scripts automatically capture `projectId` and `taskId`.
4. Explore **Realtime SSE**, **Sandbox Billing**, and **Audit Logs** endpoints directly.
