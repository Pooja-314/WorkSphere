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

`.github/workflows/release.yml` runs these steps with `infra/deploy/deploy-release.sh`. Steps 1–6 leave the running version untouched when they fail.

1. **Check CI:** `verify-ci.mjs` stops the release unless the newest `ci.yml` push run for this exact commit succeeded.
2. **Pull Images:** `ghcr.io/<owner>/worksphere/{api,worker,analytics,web,migrate}:sha-<commit>`. The `migrate` image carries the migrations, SQL and scripts of that commit. Nothing is read from an older copy on the server.
3. **Check the Server and Database:** the Compose file and Caddyfile on the server must equal the released ones, and `check-migrations.mjs before` refuses a database with unfinished, edited or newer migrations.
4. **Back Up (production):** `backup-db.sh` as `worksphere_bootstrap`.
5. **Migrate:** `prisma migrate deploy` as `worksphere_admin`, then `02-apply-definer-ownership.sql` as `worksphere_bootstrap`. Migrations must stay compatible with the running version.
6. **Check Again:** `check-migrations.mjs after` and `assert-security.sql`.
7. **Roll Out:** `docker compose up -d --remove-orphans`, then HTTP `200` on `/health`, `/ready`, `/analytics/health` and `/`.
8. **Roll Back:** automatic only if step 7 had started, to `PROD_LAST_KNOWN_GOOD_TAG`; or by hand with `rollback_tag`. It changes images only, never the database.

### Required GitHub Settings

| Setting                                                        | Where                    | Note                                                                                                     |
| -------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `STAGING_` / `PROD_` + `DEPLOY_HOST`, `DEPLOY_USER`, `SSH_KEY` | Environment secrets      | A missing one now fails the release                                                                      |
| `STAGING_SSH_KNOWN_HOSTS`, `PROD_SSH_KNOWN_HOSTS`              | Environment secrets      | The server's `known_hosts` line. Compare it with the key shown on the server itself before saving it     |
| `STAGING_BASE_URL`, `PROD_BASE_URL`                            | Variables                | Needed for the health check                                                                              |
| `RELEASE_DRY_RUN=true`                                         | Repository variable      | Only to run the workflow without a server. Without it, missing servers count as a failure, not a success |
| Required reviewers                                             | `production` environment | The workflow cannot check this itself                                                                    |

## 3. Automated Backup & Restore Verification

### Backup Script (`infra/deploy/backup-db.sh`)

- Needs a role that can read every row: `worksphere_bootstrap`, or another with `BYPASSRLS`. `worksphere_admin` cannot, because row-level security is forced on it.
- Creates `<name>.dump`, `<name>.dump.security` (every owner, grant and policy) and `<name>.dump.sha256`. Keep the three together.
- The `.dump` name appears only after the archive was read back in full. On any problem the exit code is not zero, the output has a `BACKUP FAILED` line, and no archive appears.
- Reads `PG*` variables from the environment only. Prunes archives older than `BACKUP_RETENTION_DAYS` (default `14`), and only after a good backup.

```bash
# Example scheduled cron invocation (daily at 02:00 UTC). Alert on a non-zero exit code.
PGHOST=postgres PGPORT=5432 PGDATABASE=worksphere PGUSER=worksphere_bootstrap \
  BACKUP_DIR=/var/backups/worksphere BACKUP_RETENTION_DAYS=14 \
  /opt/worksphere/infra/deploy/backup-db.sh
```

### Restore (`infra/deploy/restore-db.sh`)

```bash
PGHOST=postgres PGUSER=worksphere_bootstrap \
  ./infra/deploy/restore-db.sh /var/backups/worksphere/<name>.dump worksphere_restored
```

1. On a new server, let `01-init-roles.sh` create the roles first. Do **not** restore into the database it prepared: its default grants would let the application delete audit logs.
2. The script creates a new database, never overwrites one, and compares every owner, grant and policy with the source. If one differs, it removes the new database and fails.
3. Check the data, then set `POSTGRES_DB` and `DATABASE_MIGRATION_URL` to the new name and restart the API, worker and analytics. Keep the old database until you are sure.

Use the same PostgreSQL major version as the source. Archives made before the `.security` file existed hold no permissions and are refused.

### Automated Restore Verification (`infra/deploy/restore-verify-db.sh`)

Runs `restore-db.sh` into a temporary database, asserts at least 23 tables and 22 with forced row-level security, prints row counts, and always drops the temporary database.

## 4. Production Readiness Checklist

- [ ] `NODE_ENV=production`, `COOKIE_SECURE=true`, strong 32+ char `JWT_ACCESS_SECRET` and `COOKIE_SECRET`
- [ ] `WEBHOOK_ENCRYPTION_KEYS` populated with non-placeholder key material and active version set
- [ ] Runtime services authenticate strictly as `worksphere_app`, `worksphere_authenticator`, and `worksphere_platform_auditor`
- [ ] Caddy `WORKSPHERE_DOMAIN` configured with valid DNS A/AAAA records for Let's Encrypt TLS
- [ ] Daily `backup-db.sh` cron active and weekly `restore-verify-db.sh` drill passing
- [ ] GitHub Environments `staging` and approval-gated `production` configured with scoped secrets
