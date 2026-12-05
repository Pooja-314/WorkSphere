# Infrastructure & Operations (`infra`)

Docker Compose configurations, PostgreSQL role bootstrap scripts, reverse proxy configs, and backup/restore tooling (Assessments 09, 14, 15).

## Local Development Stack (`infra/docker/docker-compose.local.yml`)

All published ports are bound strictly to `127.0.0.1` (loopback only) so local infrastructure is never exposed to your LAN/Wi-Fi.

| Service    | Image                            | Loopback Ports                                        | Purpose                                                        | Health Check                                        |
| :--------- | :------------------------------- | :---------------------------------------------------- | :------------------------------------------------------------- | :-------------------------------------------------- |
| `postgres` | `postgres:16-alpine`             | `127.0.0.1:5432`                                      | Authoritative PostgreSQL database with 6-role separation & RLS | `pg_isready`                                        |
| `redis`    | `redis:7-alpine`                 | `127.0.0.1:6379`                                      | BullMQ queues, Socket.IO pub/sub adapter, rate limits, cache   | `redis-cli ping`                                    |
| `mailpit`  | `axllent/mailpit:v1.21`          | `127.0.0.1:1025` (SMTP), `127.0.0.1:8025` (Web UI)    | Local SMTP capture server & inbox UI (₹0)                      | `/mailpit readyz` (HTTP `/readyz` + SMTP)           |
| `minio`    | `pgsty/minio@sha256:b6bfe723...` | `127.0.0.1:9000` (S3 API), `127.0.0.1:9001` (Console) | Local S3-compatible object storage (₹0)                        | `curl -fsS http://127.0.0.1:9000/minio/health/live` |

### Pinned Image Choices

- **`axllent/mailpit:v1.21`**: Supports native `/mailpit readyz` CLI and HTTP `GET /readyz` health endpoints in a minimal container.
- **`pgsty/minio@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372`** (MinIO `RELEASE.2026-08-04T00-00-00Z`, GNU AGPLv3):
  - **Why needed:** Upstream MinIO removed/restricted anonymous container pulls from `minio/minio` on Docker Hub and `quay.io/minio/minio`.
  - **Source & Provenance:** Built and published by the **Pigsty (`pgsty`)** open-source PostgreSQL/infrastructure team (originally `github.com/pgsty/minio`, evolved/rebranded to `github.com/pgsty/silo` on GitHub & Docker Hub).
  - **Maintenance Status:** Actively maintained community fork providing multi-arch builds (`amd64`/`arm64`), security patch backports, restored open-source web console, and bundled `curl`/`mc`.
  - **Scope:** Pinned by immutable SHA256 digest for **local development only**; production uses any S3-compatible provider (AWS S3 / Cloudflare R2) via env vars with zero code changes.

## PostgreSQL 6-Role Security Architecture

`infra/docker/postgres/01-init-roles.sh` (fresh volumes) and `infra/docker/postgres/provision-new-roles.sh` (atomic idempotent provisioning on existing volumes) enforce a 6-role separation with zero hardcoded passwords (using PostgreSQL 16 `\getenv`):

1. **`worksphere_bootstrap`** (`rolsuper = true`): Initial PostgreSQL superuser created by the official image. Used **only** during initial bootstrap and post-migration function ownership transfer (`02-apply-definer-ownership.sql`). Never used by Prisma or runtime services.
2. **`worksphere_admin`** (`rolsuper = false`, `rolbypassrls = false`, `rolcreatedb = false`): Non-superuser owner of the `worksphere` database and `public`/`private` schemas. Used exclusively via `DATABASE_MIGRATION_URL` by `prisma migrate deploy`.
3. **`worksphere_app`** (`rolsuper = false`, `rolbypassrls = false`): Least-privilege runtime role (`DATABASE_URL`). Subject to `FORCE ROW LEVEL SECURITY` on all 20 identity/tenant tables, column-level `UPDATE` restrictions (`users`, `memberships`, `invitations`, and the 4 event tables), append-only overrides (`audit_logs`, `task_activities`, `platform_audit_logs`), and `EXECUTE` strictly on the 3 boolean `private.*` RLS helpers (zero access to `private.auth_*`).
4. **`worksphere_authenticator`** (`rolsuper = false`, `rolbypassrls = false`): Restricted backend-only auth-lookup role (`DATABASE_AUTH_URL`). Has **zero** `USAGE` on `public` and `EXECUTE` strictly on the 3 `private.auth_*` lookup functions (`auth_find_user_by_email`, `auth_find_refresh_token`, `auth_find_invitation_by_token`).
5. **`worksphere_auth_definer`** (`NOLOGIN`, `rolsuper = false`, `rolbypassrls = true`): Non-login internal owner of the 6 read-only `private.*` `SECURITY DEFINER` functions (`SET search_path = pg_catalog`), with narrow `SELECT`-only grants on `public.users`, `public.refresh_tokens`, `public.memberships`, and `public.invitations` (no `CREATE`, no write privileges).
6. **`worksphere_platform_auditor`** (`rolsuper = false`, `rolbypassrls = false`): Dedicated read-only role (`DATABASE_PLATFORM_AUDIT_URL`) granted `SELECT`-only on `public.platform_audit_logs`, with zero access to tenant business tables or identity tables.

### PostgreSQL Init Script Single-Run Behavior

Docker's official `postgres` image executes scripts in `/docker-entrypoint-initdb.d/` **only once**, when the `worksphere_pgdata` volume is initially empty. Restarting the container will **not** re-run `01-init-roles.sh`.

- To re-initialize a fresh local database from scratch: `docker compose --env-file .env -f infra/docker/docker-compose.local.yml down -v`
- Any schema or RLS policy changes after initial bootstrap must be added as versioned Prisma migrations.
