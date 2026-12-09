# Assessment 14 — Production Deployment, TLS Reverse Proxy & Backup/Restore Operations

## 1. Production Edge & Network Topology

WorkSphere deploys behind **Caddy 2** (`infra/deploy/Caddyfile`) as the sole public ingress on ports `80` and `443` (`infra/docker/docker-compose.yml`). All backend services and data stores reside on internal Docker networks (`worksphere_app` and `worksphere_data` with `internal: true`) and are **never** exposed to the public internet.

### Reverse Proxy Routing (`infra/deploy/Caddyfile`)

| Public Path    | Upstream Service | Notes                                                                              |
| -------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `/api/*`       | `api:4000`       | Express v5 API with active `/health` upstream health probe                         |
| `/health`      | `api:4000`       | Liveness probe for uptime monitors and CI/CD deploy gates                          |
| `/ready`       | `api:4000`       | Readiness probe verifying PostgreSQL connectivity across runtime pools             |
| `/analytics/*` | `analytics:8000` | Strips `/analytics` prefix (`handle_path`); protected by `ANALYTICS_SERVICE_TOKEN` |
| `/*`           | `web:3000`       | Next.js standalone frontend                                                        |

### Publicly Blocked Services

PostgreSQL (`5432`), Redis (`6379`), MinIO (`9000`/`9001`), and Mailpit (`1025`/`8025`) have **zero host port mappings** in `infra/docker/docker-compose.yml` and attach exclusively to the `internal: true` `worksphere_data` network.

### Edge Security Headers

Caddy enforces automatic HTTPS TLS (Let's Encrypt in production, internal CA on `localhost`), disables its admin API (`admin off`), strips `Server` and `X-Powered-By`, and sets:

- `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`

## 2. Zero-Downtime Release & Migration Sequence

1. **Pre-Release Snapshot:** Run `./infra/deploy/backup-db.sh` with `PG*` variables sourced from `.env.production` (automated in `.github/workflows/release.yml` before production rollout).
2. **Pull Pinned Immutable Images:** Pull `ghcr.io/<owner>/worksphere/{api,worker,analytics,web}:<tag>`.
3. **Apply Backward-Compatible Migrations:** Run `npx prisma migrate deploy` as `worksphere_admin` (`DATABASE_MIGRATION_URL`), followed by `02-apply-definer-ownership.sql` when any `private.*` function is added or modified.
4. **Roll Out Application Containers:** `docker compose --env-file .env.production -f infra/docker/docker-compose.yml up -d --remove-orphans`.
5. **Post-Deploy Health Gate:** Verify HTTP `200` on `/health`, `/ready`, `/analytics/health`, and `/`.
6. **Automatic or Manual Rollback:** On gate failure, `.github/workflows/release.yml` executes the `rollback` job targeting `PROD_LAST_KNOWN_GOOD_TAG` (or explicit `rollback_tag`).

## 3. Automated Backup & Restore Verification

### Backup Script (`infra/deploy/backup-db.sh`)

- Produces compressed PostgreSQL custom-format archives (`pg_dump --format=custom --compress=9 --no-owner --no-privileges`) with `umask 077`.
- Reads `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSWORD` strictly from the environment — zero credentials in CLI arguments or logs.
- Writes a companion `.sha256` manifest (`sha256sum` / `shasum -a 256`) and verifies non-zero archive size.
- Prunes archives older than `BACKUP_RETENTION_DAYS` (default `14` days).

```bash
# Example scheduled cron invocation (daily at 02:00 UTC)
PGHOST=postgres PGPORT=5432 PGDATABASE=worksphere PGUSER=worksphere_admin \
  BACKUP_DIR=/var/backups/worksphere BACKUP_RETENTION_DAYS=14 \
  /opt/worksphere/infra/deploy/backup-db.sh
```

### Automated Restore Verification (`infra/deploy/restore-verify-db.sh`)

Backups are not trusted until restored and verified. `restore-verify-db.sh`:

1. Validates the archive's SHA-256 checksum against `<archive>.sha256` before touching PostgreSQL.
2. Creates an isolated temporary database (`worksphere_restore_verify_<timestamp>_<pid>`) with a `trap cleanup EXIT` handler that terminates connections and drops the temporary DB unconditionally.
3. Restores the dump via `pg_restore --no-owner --no-privileges --exit-on-error`.
4. Asserts **at least 23 public application tables** exist (`information_schema.tables`).
5. Asserts **at least 22 tables have `ENABLE` + `FORCE ROW LEVEL SECURITY`** (`pg_class.relrowsecurity AND pg_class.relforcerowsecurity`).
6. Outputs a live row-count integrity summary across `users`, `organizations`, `memberships`, `projects`, `tasks`, `outbox_events`, and `audit_logs`, then drops the temporary database.

## 4. Production Readiness Checklist

- [ ] `NODE_ENV=production`, `COOKIE_SECURE=true`, strong 32+ char `JWT_ACCESS_SECRET` and `COOKIE_SECRET`
- [ ] `WEBHOOK_ENCRYPTION_KEYS` populated with non-placeholder key material and active version set
- [ ] Runtime services authenticate strictly as `worksphere_app`, `worksphere_authenticator`, and `worksphere_platform_auditor`
- [ ] Caddy `WORKSPHERE_DOMAIN` configured with valid DNS A/AAAA records for Let's Encrypt TLS
- [ ] Daily `backup-db.sh` cron active and weekly `restore-verify-db.sh` drill passing
- [ ] GitHub Environments `staging` and approval-gated `production` configured with scoped secrets
