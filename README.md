# WorkSphere

**Multi-Tenant Project Management & Workflow Automation Platform**

WorkSphere is an enterprise-oriented SaaS platform enabling multiple organizations to manage teams, projects, milestones, tasks, subtasks, comments, attachments, workflow automation rules, outbound webhooks, notifications, audit logs, and delivery analytics with strict database-enforced multi-tenant isolation.

---

## Problem

Companies that share one project tool must never see each other's work, even when a developer forgets a filter. WorkSphere puts that guarantee in the database, and applies the same rule to files, live updates and background jobs.

## Key features

- Organizations, teams, projects, milestones, tasks, comments and attachments, with five roles
- Row-level security enforced by PostgreSQL for a role that cannot bypass it
- Live updates, workflow rules, signed webhooks with retries, reminders
- Conflict detection when two people edit the same task
- Append-only audit log

**Demonstration video:** not published yet. The recording script is in [docs/demo-script.md](docs/demo-script.md); add the YouTube link here after uploading.

## Architecture Overview

WorkSphere uses a modular multi-service architecture with clear ownership boundaries:

- **Frontend (`apps/web`):** Next.js 15 App Router, React 19, TypeScript, Tailwind CSS, TanStack Query v5, Zod. Supports 5 roles (`Platform Administrator`, `Organization Owner`, `Project Manager`, `Team Member`, `Auditor`).
- **Core API (`apps/api`):** Node.js 22, Express 5, TypeScript, Prisma Client / `pg`, Zod, Argon2id, Pino structured logging, Swagger UI (`/api/v1/docs`), and Server-Sent Events (`/api/v1/organizations/:orgId/events/stream`).
- **Background Worker (`apps/worker`):** Node.js 22, BullMQ, Redis, transactional outbox relay (`FOR UPDATE SKIP LOCKED`), exponential-backoff retries, dead-letter queue, workflow executor, SSRF-hardened webhook dispatcher, and overdue-task scanner.
- **Analytics Service (`apps/analytics`):** Independently deployable Python 3 FastAPI + Pydantic v2 service computing project health, workload distribution, cycle-time, and delivery-summary telemetry (authenticated via constant-time `X-Service-Token`).
- **Streaming Processor (`packages/python-processor`):** Reusable memory-bounded Python generator package for processing large CSV/JSONL task-activity exports (`50,000` rows in `1.293 MiB` peak memory).
- **Data & Infrastructure (`infra/`):** PostgreSQL 16 with 6 least-privilege roles and `FORCE ROW LEVEL SECURITY`, Redis 7, MinIO (S3-compatible object storage), Mailpit (local SMTP), and Caddy 2 reverse proxy.

See [docs/architecture/repository-structure.md](docs/architecture/repository-structure.md) and [docs/assessments/A15-architecture-incident-response.md](docs/assessments/A15-architecture-incident-response.md) for architecture, ER, and sequence diagrams.

---

## Technology Stack

| Layer               | Technologies                                                                                |
| :------------------ | :------------------------------------------------------------------------------------------ |
| **Frontend**        | React 19, Next.js 15 App Router, TypeScript 5.7, Tailwind CSS, TanStack Query v5, Zod       |
| **Core Backend**    | Node.js 22, Express 5, TypeScript, `pg` + Prisma 6, Argon2id, JWT, Pino                     |
| **Worker & Queues** | BullMQ, Redis 7, Transactional Outbox Relay, Dead-Letter Queue                              |
| **Python Services** | Python 3.12+, FastAPI, Pydantic v2, Uvicorn, Ruff, pytest, HTTPX                            |
| **Database**        | PostgreSQL 16 (`FORCE ROW LEVEL SECURITY`, 6 isolated roles, append-only audit triggers)    |
| **Storage & Email** | MinIO / S3 (AWS SigV4), Mailpit / SMTP                                                      |
| **Testing**         | Jest, Supertest, Vitest, React Testing Library, Playwright (Chromium), pytest, HTTPX        |
| **DevOps & Docs**   | Docker multi-stage builds, Docker Compose v2, Caddy 2, GitHub Actions, OpenAPI 3.1, Postman |

---

## Prerequisites

- **Node.js** `>= 20.x` (Node 22 recommended) & **npm** `>= 10.x`
- **Python** `>= 3.11` (Python 3.12+ recommended)
- **Git** `>= 2.30`
- **Docker Desktop** with Docker Compose v2

---

## Repository Structure

```text
WorkSphere/
├── apps/
│   ├── api/                 # Express 5 REST API, Auth, RBAC, SSE, Analytics proxy, OpenAPI docs
│   ├── web/                 # Next.js 15 App Router UI, Vitest/RTL tests, Playwright E2E suite
│   ├── worker/              # BullMQ worker, transactional outbox relay, workflows, webhook delivery
│   └── analytics/           # FastAPI analytics microservice (project-health, workload, cycle-time, delivery)
├── packages/
│   ├── shared-types/        # Shared TypeScript DTOs & RBAC types
│   └── python-processor/    # Streaming CSV/JSONL task-activity processor & tracemalloc benchmark
├── prisma/                  # Normalized PostgreSQL schema, 8 SQL migrations, deterministic seed script
├── tests/integration/       # PostgreSQL 6-role RLS & schema security integration tests
├── infra/
│   ├── docker/              # Full-stack docker-compose.yml, local infra compose, PG role init scripts
│   └── deploy/              # Caddyfile, backup, restore and release scripts
├── docs/
│   ├── assessments/         # Assessment documentation (A01–A15)
│   ├── architecture/        # Repository structure documentation
│   ├── openapi/             # Node OpenAPI 3.1 YAML & FastAPI OpenAPI JSON
│   └── postman/             # Exported Postman v2.1 collection
└── .github/                 # CI/CD workflows (ci.yml, release.yml), CODEOWNERS, PR & Issue templates
```

---

## Local Development Setup

### 1. Install Dependencies

```bash
npm install
```

For Python services (`packages/python-processor` and `apps/analytics`):

```bash
python -m venv packages/python-processor/.venv
# Windows PowerShell:
.\packages\python-processor\.venv\Scripts\Activate.ps1
# Linux / macOS / WSL:
# source packages/python-processor/.venv/bin/activate

pip install -e packages/python-processor -e apps/analytics pytest pytest-asyncio httpx ruff
```

### 2. Configure Environment Variables

Copy the local template and populate strong random secrets (never commit `.env`):

```bash
cp .env.example .env
```

Ensure `JWT_ACCESS_SECRET`, `COOKIE_SECRET`, `WEBHOOK_ENCRYPTION_KEYS` (`1:<64-hex>`), `ANALYTICS_SERVICE_TOKEN`, `SEED_DEFAULT_PASSWORD` (>= 12 chars), and the 5 PostgreSQL role passwords are set to unique local values.

### 3. Start Local Infrastructure (PostgreSQL, Redis, MinIO, Mailpit)

```bash
npm run infra:up
npm run infra:ps
```

### 4. Run Database Migrations, Security Ownership & Seed Data

```bash
# Apply Prisma migrations as worksphere_admin (DATABASE_MIGRATION_URL)
npx prisma migrate deploy

# Generate Prisma Client
npm run prisma:generate

# Enforce SECURITY DEFINER ownership & column-level privilege assertions
# Requires worksphere_bootstrap (superuser) to transfer private.* function ownership to worksphere_auth_definer
PGHOST=127.0.0.1 PGPORT=5432 PGPASSWORD="$POSTGRES_BOOTSTRAP_PASSWORD" \
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_BOOTSTRAP_USER" --dbname "$POSTGRES_DB" \
  -f infra/docker/postgres/02-apply-definer-ownership.sql

# Seed deterministic test organizations (Acme Alpha, Globex Beta), 11 users, projects, milestones & tasks
npm run db:seed
```

### 5. Build & Start Applications Locally

Build all TypeScript workspaces:

```bash
npm run build
```

Start each service in its own terminal, from the repository root so that each one finds `.env`:

```bash
# Terminal 1 — FastAPI Analytics (http://127.0.0.1:8000)
uvicorn app.main:app --app-dir apps/analytics --env-file .env --host 127.0.0.1 --port 8000

# Terminal 2 — Express Core API (http://127.0.0.1:4000)
node apps/api/dist/server.js

# Terminal 3 — BullMQ Background Worker
npm run start -w @worksphere/worker

# Terminal 4 — Next.js Frontend (http://localhost:3000)
npm run start -w @worksphere/web
```

---

## Local Full-Stack Docker Verification

To run the complete 9-service stack (PostgreSQL, Redis, MinIO, Mailpit, API, Worker, Analytics, Web, Caddy) in an isolated Compose project without colliding with `infra:up`:

```bash
WORKSPHERE_DOMAIN="http://:80" CADDY_HTTP_PORT=18080 CADDY_HTTPS_PORT=18443 \
  docker compose -p worksphere-verify --env-file .env -f infra/docker/docker-compose.yml up -d --build
```

Stop the isolated stack while preserving volumes:

```bash
docker compose -p worksphere-verify --env-file .env -f infra/docker/docker-compose.yml stop
```

---

## Testing, Linting & Quality Commands

```bash
# Formatting, ESLint & TypeScript typecheck
npm run format:check
npm run lint
npm run typecheck
npm run prisma:validate

# Integration tests use isolated services and `.env.test`, never `.env`.
# First time: see docs/testing/integration-tests.md
npm run test:integration:db

# Node API (unit + integration), Worker (both need the test services), and Web (Vitest/RTL) tests
npm run test -w @worksphere/api
npm run test -w @worksphere/worker
npm run test -w @worksphere/web

# Playwright End-to-End tests (requires live API, Web, Worker, Analytics & local infra)
npm run test:e2e -w @worksphere/web

# Python processor & FastAPI analytics tests + lint
ruff check packages/python-processor apps/analytics
pytest packages/python-processor/tests
pytest apps/analytics/tests

# Production build across all Node workspaces
npm run build
```

---

## API Documentation & Postman Collection

- **Node Express OpenAPI 3.1 Specification:** [docs/openapi/worksphere-api.openapi.yaml](docs/openapi/worksphere-api.openapi.yaml)
  - Served live at `GET /api/v1/openapi.yaml` and interactive Swagger UI at `GET /api/v1/docs`
- **FastAPI Analytics OpenAPI Specification:** [docs/openapi/worksphere-analytics.openapi.json](docs/openapi/worksphere-analytics.openapi.json)
  - Served live at `GET /openapi.json`, `GET /docs`, and `GET /redoc` on the analytics service (`:8000`)
- **Postman Collection (v2.1):** [docs/postman/worksphere.postman_collection.json](docs/postman/worksphere.postman_collection.json)

---

## Security Architecture

- **Database Multi-Tenancy:** 6 isolated PostgreSQL roles (`worksphere_bootstrap`, `worksphere_admin`, `worksphere_app`, `worksphere_authenticator`, `worksphere_auth_definer`, `worksphere_platform_auditor`) with `ENABLE` + `FORCE ROW LEVEL SECURITY` on all tenant tables and transaction-local `SET LOCAL app.current_org_id`.
- **Authentication & RBAC:** Argon2id password hashing, short-lived JWT access tokens (in-memory on frontend), rotating HttpOnly `ws_refresh_token` cookies with reuse detection, server-side DB-authoritative membership/role verification (`requireTenantContext`), and `requireTrustedOrigin` CSRF checks.
- **Data Integrity:** Optimistic concurrency (`version` column returning `409 VERSION_CONFLICT`), atomic ACID task+activity+outbox transactions, immutable append-only audit triggers, and deterministic job/delivery idempotency keys.
- **Webhook & Service Security:** Versioned HKDF + AES-256-GCM signing-secret encryption at rest, SSRF DNS/IP pinning in worker delivery, HMAC-SHA256 signature verification (`timingSafeEqual`), 300s replay protection, and fail-closed production `ANALYTICS_SERVICE_TOKEN` validation.

---

## Staging & Production Deployment, Backup & Restore

> **Deployment Status Disclosure:** Full-stack container execution (`9/9` healthy services via Caddy, API, Web, Worker, Analytics, PostgreSQL, Redis, MinIO, Mailpit) has been **verified locally** using Docker Compose (`-p worksphere-verify`). No live public cloud/staging/production domain is currently hosted.

- **Environment templates:**
  - Local: [.env.example](.env.example)
  - Integration tests: [.env.test.example](.env.test.example)
  - Staging: [.env.staging.example](.env.staging.example)
  - Production: [.env.production.example](.env.production.example)
- **Reverse proxy & TLS:** [infra/deploy/Caddyfile](infra/deploy/Caddyfile) (automatic HTTPS via Caddy, security headers, `/api/*`, `/health`, `/ready`, `/analytics/*`, `/*`)
- **CI/CD & Release Workflows:** [.github/workflows/ci.yml](.github/workflows/ci.yml) and [.github/workflows/release.yml](.github/workflows/release.yml) (GHCR publishing, staging health gate, approval-gated production rollout with pre-release backup, and automated rollback)
- **Database Backup & Restore Verification:**
  ```bash
  # Verified backup including owners, grants and RLS policies (PGUSER=worksphere_bootstrap)
  ./infra/deploy/backup-db.sh

  # Restore into a new database and compare every permission with the source
  ./infra/deploy/restore-db.sh <path-to-backup.dump> <new-database-name>

  # Do the same in an ephemeral database and assert >=23 tables & >=22 FORCE RLS tables
  ./infra/deploy/restore-verify-db.sh <path-to-backup.dump>
  ```

See [docs/assessments/A14-production-deployment.md](docs/assessments/A14-production-deployment.md) for full deployment and rollback procedures.

---

## Known Limitations & Mock / Sandbox Disclosures

| Area                           | Current Implementation / Disclosure                                                                                                                                                                                                                                                                                                                                                            |
| :----------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Email Provider**             | `EMAIL_PROVIDER=smtp` uses `SMTP_*` (login and TLS are required once `SMTP_USER` is set); `EMAIL_PROVIDER=resend` uses `RESEND_API_KEY`. Neither has been tested against a real mail provider. Tests use `MemoryMailer`.                                                                                                                                                                       |
| **Object Storage**             | Uses AWS SigV4 path-style client (`MinioObjectStorage`) verified against local MinIO (`MemoryObjectStorage` in unit tests). Compatible with S3/R2 in production via `STORAGE_*` config.                                                                                                                                                                                                        |
| **Billing / Subscriptions**    | Sandbox signed webhook provider (`POST /api/v1/webhooks/billing/sandbox`) with HMAC-SHA256 verification, 300s replay window, and DB idempotency; no real Stripe/payment processing.                                                                                                                                                                                                            |
| **Real-Time Transport**        | Implemented as tenant-partitioned Server-Sent Events (`GET /api/v1/organizations/:orgId/events/stream`) backed by cross-process Redis Pub/Sub (`TenantEventBus`), periodic DB membership/role revalidation, graceful shutdown stream draining, and authenticated frontend `useRealtimeEvents` with single-flight 401 refresh and 403 offline handling.                                         |
| **Frontend Screen Scope**      | Full role-aware dashboard covering Login, Register, Dashboard, Organization (settings, members, invitations, teams), Projects (with milestone CRUD), Tasks (with `TaskDetailPanel` subtasks/comments/attachments/activity & `409` `ConflictBanner`), Workflows, Webhooks, Notifications, Analytics (live FastAPI), Audit Logs, and Platform Admin.                                             |
| **Password Change / Reset**    | Not implemented. The application's database role deliberately cannot update password hashes, so this needs its own reviewed migration.                                                                                                                                                                                                                                                         |
| **Workflow Webhooks**          | The `DISPATCH_WEBHOOK` action sends one unsigned request per run and does not retry. Use a webhook endpoint for signed deliveries with retries.                                                                                                                                                                                                                                                |
| **Rate Limits**                | Counted in memory per API process, so limits multiply with the number of API instances.                                                                                                                                                                                                                                                                                                        |
| **Task Immutability**          | `DELETE /api/v1/organizations/:orgId/tasks/:taskId` intentionally returns `409 TASK_HAS_ACTIVITY_HISTORY` once immutable `task_activities` rows exist (preserving the append-only audit timeline); mark tasks `DONE` or `BLOCKED` instead.                                                                                                                                                     |
| **Cloud Deployment & Metrics** | Local 9-service Docker stack, authenticated `/metrics` endpoints (API + FastAPI), backup/restore verification (`docs/evidence/backup-restore-verification.log`), and 6/6 executable A15 incident drills (`docs/evidence/incident-drills.log`) are verified locally. Live GitHub Actions execution, GHCR publishing, and public cloud staging/production hosting remain external rollout steps. |

## Tenant isolation check

```bash
cd apps/api
npm test -- tenant-isolation realtime-redis
```

`tenant-isolation.integration.test.ts` reads the published API description and calls **every** organization endpoint as the owner of another organization, then tries direct SQL, file download and the platform audit log. Endpoints added to the API description are covered automatically. Background jobs are covered in `apps/worker/tests/integration/domain-consumer.integration.test.ts`.

## What is simulated

| Area                 | Status           | What it really does                                                   |
| -------------------- | ---------------- | --------------------------------------------------------------------- |
| Tenant isolation     | Real             | PostgreSQL row-level security, checked by the tests below             |
| Object storage       | Real             | S3 protocol, tested against MinIO                                     |
| Live updates, queues | Real             | Redis through `ioredis` and BullMQ                                    |
| Billing              | **Simulated**    | Signed sandbox webhooks. No payment provider.                         |
| Email                | Real SMTP, local | Goes to Mailpit in development. Not tested with a real mail provider. |
| Password reset       | Not implemented  | See the limitations above                                             |
