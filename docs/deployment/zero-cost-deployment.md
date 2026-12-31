# WorkSphere — Zero-Cost (₹0) Public Deployment Guide

This guide deploys WorkSphere publicly over HTTPS using exclusively **₹0 forever** hosting tiers with **no credit card required**, while preserving multi-tenant PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`), `HttpOnly; SameSite=Lax; Secure` refresh cookies, S3-compatible attachments, FastAPI analytics, and BullMQ background workflows.

---

## 1. Architecture Overview

| Component                         | Provider (₹0, No Card)   | Notes                                                                                                                                      |
| --------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web` (Next.js 16.5.1)       | **Vercel Hobby**         | Always-on HTTPS, proxies `/api/:path*` → Render API via `API_UPSTREAM_URL` rewrite so refresh cookies remain same-origin (`SameSite=Lax`). |
| `apps/api` (Express + Socket/SSE) | **Render Free** (Docker) | 512 MB RAM, sleeps after 15m idle (~30–60s cold start).                                                                                    |
| `apps/analytics` (FastAPI)        | **Render Free** (Docker) | 512 MB RAM, set `PORT=8000` so Render probes port 8000 cleanly.                                                                            |
| `apps/worker` (BullMQ + Outbox)   | **Render Free** (Docker) | Set `WORKER_HEALTH_PORT=10000` (or `PORT`) to expose `GET /health` for Render Free Web Service liveness checks.                            |
| PostgreSQL 16 + S3 Storage        | **Supabase Free**        | 500 MB Postgres (non-expiring; pauses after 7d idle, 1-click resume) + 1 GB S3-compatible Storage (`worksphere-attachments`).              |
| Redis (BullMQ + Pub/Sub)          | **Redis Cloud Free**     | 30 MB RAM, native TCP `redis://`, unlimited commands.                                                                                      |

> **Local Docker scripts are unchanged:** `infra/docker/postgres/01-init-roles.sh` and `02-apply-definer-ownership.sql` remain untouched for local Docker Compose and CI.

---

## 2. Required Environment Variable Names (No Secret Values)

Generate all secrets locally with a CSPRNG (e.g., `openssl rand -hex 32`) and store them only in each provider's dashboard. Never commit secrets to Git.

### `apps/web` (Vercel Hobby)

- `API_UPSTREAM_URL` (Render `apps/api` HTTPS base URL, e.g. `https://<api-service>.onrender.com`)
- `NEXT_PUBLIC_API_URL` (`/api/v1` — uses the same-origin Next.js rewrite)
- `NEXT_PUBLIC_WS_URL` (Render `apps/api` HTTPS URL for SSE)

### `apps/api` (Render Free — Docker `apps/api/Dockerfile`)

- `NODE_ENV` (`production`)
- `HOST` (`0.0.0.0`)
- `PORT` (`4000`)
- `LOG_LEVEL` (`info`)
- `CORS_ORIGINS` (exact Vercel HTTPS origin, no wildcard)
- `DATABASE_URL` (Supabase Session Pooler port `5432`, user `worksphere_app.<project-ref>`, `sslmode=require`)
- `DATABASE_AUTH_URL` (Supabase Session Pooler port `5432`, user `worksphere_authenticator.<project-ref>`, `sslmode=require`)
- `DATABASE_PLATFORM_AUDIT_URL` (Supabase Session Pooler port `5432`, user `worksphere_platform_auditor.<project-ref>`, `sslmode=require`)
- `SUPABASE_PROJECT_REF` _(optional; pins the expected Supavisor `<project-ref>` across DB URLs)_
- `REDIS_URL` (Redis Cloud `redis://` URL)
- `JWT_ACCESS_SECRET` (32+ random chars)
- `JWT_ACCESS_TTL` (`15m`)
- `JWT_REFRESH_TTL_DAYS` (`7`)
- `COOKIE_SECRET` (32+ random chars)
- `COOKIE_DOMAIN` (Vercel hostname or omit for host-only)
- `COOKIE_SECURE` (`true`)
- `ANALYTICS_SERVICE_URL` (Render `apps/analytics` HTTPS URL)
- `ANALYTICS_SERVICE_TOKEN` (32+ random chars, must match `apps/analytics`)
- `STORAGE_ENDPOINT` (Supabase S3 endpoint `https://<project-ref>.supabase.co/storage/v1/s3`)
- `STORAGE_REGION` (Supabase project region)
- `STORAGE_BUCKET` (`worksphere-attachments`)
- `STORAGE_ACCESS_KEY` (Supabase S3 access key ID)
- `STORAGE_SECRET_KEY` (Supabase S3 secret access key)
- `STORAGE_FORCE_PATH_STYLE` (`true`)
- `WEBHOOK_ENCRYPTION_KEYS` (`1:<32+-char-random-key>`)
- `WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION` (`1`)
- `EMAIL_PROVIDER` (`resend`; with `memory` nothing is delivered, so nobody can accept an invitation. Render Free blocks SMTP ports 25, 465 and 587.)
- `RESEND_API_KEY` (from Resend)
- `EMAIL_FROM` (an address on a domain verified with Resend)
- `TRUST_PROXY_HOPS` (number of proxies in front of the API; see the note in section 4)

### `apps/analytics` (Render Free — Docker `apps/analytics/Dockerfile`)

- `NODE_ENV` (`production`)
- `PORT` (`8000`)
- `LOG_LEVEL` (`INFO`)
- `ANALYTICS_SERVICE_TOKEN` (must match `apps/api`)

### `apps/worker` (Render Free — Docker `apps/worker/Dockerfile`)

- `NODE_ENV` (`production`)
- `LOG_LEVEL` (`info`)
- `DATABASE_URL` (Supabase Session Pooler port `5432`, user `worksphere_app.<project-ref>`, `sslmode=require`)
- `SUPABASE_PROJECT_REF` _(optional; pins the expected Supavisor `<project-ref>`)_
- `REDIS_URL` (Redis Cloud `redis://` URL)
- `WEBHOOK_ENCRYPTION_KEYS` (must match `apps/api`)
- `WEBHOOK_ENCRYPTION_ACTIVE_KEY_VERSION` (`1`)
- `EMAIL_PROVIDER` (`resend`, with the same `RESEND_API_KEY` and `EMAIL_FROM` as the API)
- `OUTBOX_POLL_INTERVAL_MS` (`15000`)
- `OVERDUE_SCAN_INTERVAL_MS` (`600000`)
- `PORT` (`10000`)
- `WORKER_HEALTH_PORT` (`10000`)

### One-Time Database Bootstrap (Local CLI Only — Never Set on Runtime Services)

- `SUPABASE_POSTGRES_DIRECT_URL` (Supabase `postgres` role connection string)
- `POSTGRES_ADMIN_SCRAM_HASH` (precomputed SCRAM-SHA-256 verifier from `scripts/generate-pg-scram.mjs`)
- `POSTGRES_APP_SCRAM_HASH` (precomputed SCRAM-SHA-256 verifier)
- `POSTGRES_AUTHENTICATOR_SCRAM_HASH` (precomputed SCRAM-SHA-256 verifier)
- `POSTGRES_PLATFORM_AUDITOR_SCRAM_HASH` (precomputed SCRAM-SHA-256 verifier)
- `DATABASE_MIGRATION_URL` (user `worksphere_admin` with raw password; local CLI only)
- `SEED_DEFAULT_PASSWORD` (demo seed password only)

---

## 3. Deployment Sequence

### Step 1 — Provision Supabase (PostgreSQL + S3 Storage)

1. Create a free Supabase project and create a private Storage bucket named `worksphere-attachments`. Generate S3 credentials under **Project Settings → Storage**.
2. Generate 192-bit printable-ASCII role passwords and precomputed SCRAM-SHA-256 verifiers **offline** using `scripts/generate-pg-scram.mjs` (zero external dependencies; never pass passwords as CLI arguments, never write passwords to files, and never run with shell `set -x`):
   ```bash
   # Repeat for admin, app, authenticator, and platform_auditor roles.
   # Example for worksphere_app (keep raw password only in your password manager
   # and Render's encrypted DATABASE_URL env var):
   RAW_APP_PW="$(node scripts/generate-pg-scram.mjs --generate-password)"
   export POSTGRES_APP_SCRAM_HASH="$(printf '%s' "$RAW_APP_PW" | node scripts/generate-pg-scram.mjs)"
   # Copy $RAW_APP_PW into your password manager / Render DATABASE_URL, then:
   unset RAW_APP_PW
   ```
   - **Bootstrap env vars (`POSTGRES_*_SCRAM_HASH`):** Hold **only** the `SCRAM-SHA-256$4096:...` verifiers; `01-init-roles-supabase.sql` rejects plaintext passwords fail-closed.
   - **Render runtime env vars (`DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_PLATFORM_AUDIT_URL`):** Hold the corresponding raw passwords inside Render's encrypted environment variable store so the PostgreSQL driver can perform SCRAM-SHA-256 authentication.
3. Run the managed bootstrap script (do **not** pass `-a` or `-e` to `psql`, and keep shell tracing off):
   ```bash
   psql -v ON_ERROR_STOP=1 "$SUPABASE_POSTGRES_DIRECT_URL" \
     -f infra/docker/postgres/managed/01-init-roles-supabase.sql
   ```
4. Run Prisma migrations as `worksphere_admin`:
   ```bash
   DATABASE_MIGRATION_URL="postgresql://worksphere_admin:<admin-password>@<host>:5432/postgres?sslmode=require" \
     npx prisma migrate deploy
   ```
5. Apply post-migration `SECURITY DEFINER` ownership, pinned `search_path = pg_catalog`, `EXECUTE` ACLs, and fail-fast RLS assertions:
   ```bash
   psql -v ON_ERROR_STOP=1 "$SUPABASE_POSTGRES_DIRECT_URL" \
     -f infra/docker/postgres/managed/02-apply-definer-ownership-supabase.sql
   ```
6. Optionally seed demo organizations and users:
   ```bash
   DATABASE_URL="postgresql://worksphere_app:<app-password>@<host>:5432/postgres?sslmode=require" \
     SEED_DEFAULT_PASSWORD="<demo-password>" npm run db:seed
   ```

### Password Rotation

Because `01-init-roles-supabase.sql` is idempotent (`ALTER ROLE ... PASSWORD`), rotate any role's password by:

1. Generating a fresh 192-bit password and SCRAM-SHA-256 verifier offline via `scripts/generate-pg-scram.mjs`.
2. Re-running `01-init-roles-supabase.sql` with the updated `POSTGRES_*_SCRAM_HASH` verifier(s) (without `-a`/`-e` or `set -x`).
3. Updating the matching runtime `DATABASE_*_URL` in Render's encrypted environment variables and redeploying the affected service(s), then clearing local shell variables (`unset`).

### Step 2 — Provision Redis Cloud Free

1. Create a 30 MB Free Redis database (no credit card) and copy the `redis://` connection URL.

### Step 3 — Deploy Backend Services on Render Free

1. Create three Docker Web Services connected to `Pooja-314/WorkSphere` (Docker build context `.`):
   - `worksphere-analytics` → Dockerfile `apps/analytics/Dockerfile`, health check `/health`
   - `worksphere-api` → Dockerfile `apps/api/Dockerfile`, health check `/health`
   - `worksphere-worker` → Dockerfile `apps/worker/Dockerfile`, health check `/health` (with `WORKER_HEALTH_PORT=10000` and `PORT=10000`)
2. Configure the environment variables listed in Section 2.

### Step 4 — Deploy `apps/web` on Vercel Hobby

1. Import `Pooja-314/WorkSphere` in Vercel Hobby:
   - **Root Directory:** `apps/web`
   - **Build Command:** `cd ../.. && npm run build -w @worksphere/shared-types && npm run build -w @worksphere/web`
2. Set `API_UPSTREAM_URL`, `NEXT_PUBLIC_API_URL=/api/v1`, and `NEXT_PUBLIC_WS_URL`.
3. Update `CORS_ORIGINS` on Render `worksphere-api` to the exact Vercel `https://...` URL and redeploy `worksphere-api`.

---

## 4. Free-Tier Operational Notes & Backups

- **Cold Starts:** Render Free services spin down after 15 minutes of inactivity (~30–60s cold start). Before an evaluation demo, warm `GET /health` on `worksphere-api`, `worksphere-analytics`, and `worksphere-worker`.
- **Supabase Pause:** Supabase Free pauses after 7 days of inactivity (1-click resume preserves all data).
- **Rate Limits Behind Vercel:** Browser requests reach the API through Vercel and then Render's own proxies. With the default `TRUST_PROXY_HOPS=1` the API may see Vercel's address instead of the visitor's, so all visitors share one sign-in limit. Check a staging request log, then set the number of hops that yields the visitor's address. Never set it higher: clients could then fake their address.
- **Upgrading:** Back up, run `npx prisma migrate deploy` as `worksphere_admin`, then deploy the new API and worker. Migration `202612240001` cannot be reversed once a member with comments or files has been removed. Migration `202612250001` pauses webhooks and webhook rules whose author is not certain or no longer a manager; look for `WEBHOOK_PAUSED_NO_AUTHORIZER` in the audit log, check the address and turn them back on.
- **Manual Backups:** Take a `pg_dump` snapshot via `SUPABASE_POSTGRES_DIRECT_URL` before and after demo seeding.
