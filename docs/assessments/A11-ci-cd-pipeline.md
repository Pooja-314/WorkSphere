# Assessment 11 — CI/CD Pipeline & Automated Release Governance

## 1. Continuous Integration (`.github/workflows/ci.yml`)

Triggered on every `push` and `pull_request` targeting `main` and `feat/**`, with minimal `contents: read` permissions and per-ref concurrency cancellation (`cancel-in-progress: true`).

### Pipeline Jobs

| Job             | Dependencies                   | Gates Enforced                                                                                                                                                                                           |
| --------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node-quality`  | —                              | `npm ci`, `npm run prisma:validate`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build`                                                                                        |
| `node-tests`    | —                              | Ephemeral PostgreSQL 16 + Redis 7 service containers, `01-init-roles.sh`, `prisma migrate deploy`, `02-apply-definer-ownership.sql`, `db:seed`, `test:db`, worker tests, API tests, Web Vitest/RTL tests |
| `python-tests`  | —                              | Python 3.12, installs `packages/python-processor` and `apps/analytics`, `ruff check`, `pip-audit`, `pytest` for both suites                                                                              |
| `security-scan` | —                              | `npm audit --audit-level=high`, regex secret-pattern scan across tracked files, Hadolint error-gate on all 4 Dockerfiles                                                                                 |
| `docker-build`  | `node-quality`, `python-tests` | Matrix BuildKit builds (`api`, `worker`, `analytics`, `web`) with `NEXT_PUBLIC_*` build args and GitHub Actions layer caching (`cache-from: type=gha`, `mode=max`)                                       |
| `e2e-tests`     | `node-quality`, `python-tests` | Live PostgreSQL 16 + Redis 7 + MinIO + API + Worker + FastAPI + Next.js production server, Playwright Chromium E2E suite (16 tests), HTML report artifact upload                                         |

### Ephemeral Credential Isolation in CI

`node-tests` generates fresh random role passwords and cryptographic keys at runtime using `openssl rand -hex`, registers every generated secret with `::add-mask::`, and runs the real 6-role PostgreSQL bootstrap (`01-init-roles.sh`) and ownership assertion script (`02-apply-definer-ownership.sql`). Zero static secrets exist in workflow files.

## 2. Continuous Delivery & Release Pipeline (`.github/workflows/release.yml`)

Triggered on semantic version tags (`v*.*.*`) or manual `workflow_dispatch` (supporting explicit `release_tag` deployment or `rollback_tag` recovery).

### Release Stages

1. **`publish-images`:**
   - Authenticates to GitHub Container Registry (`ghcr.io`) using scoped `GITHUB_TOKEN` (`packages: write`) and normalizes uppercase GitHub owner names to lowercase.
   - Builds and pushes all 4 multi-stage images (`worksphere/api`, `worksphere/worker`, `worksphere/analytics`, `worksphere/web`) tagged with both the immutable release tag and `sha-<commit>`.
2. **`deploy-staging` (`environment: staging`):**
   - Pulls the immutable release tag on the staging host, runs `npx prisma migrate deploy`, and restarts services with `docker compose --env-file .env.staging -f infra/docker/docker-compose.yml up -d --remove-orphans`.
   - Runs an automated post-deploy health-check gate probing `/health`, `/ready`, `/analytics/health`, and `/` with bounded retries (`--retry 5 --retry-delay 5`). Production deployment is blocked if any probe fails.
3. **`deploy-production` (`environment: production`):**
   - Protected by GitHub Environments required reviewers (manual approval gate).
   - Validates prerequisites, sources `.env.production` inside an isolated subshell to supply `PG*` variables without echoing credentials, and executes `./infra/deploy/backup-db.sh` prior to rollout so a SHA-256 verified point-in-time PostgreSQL snapshot exists before any schema or container change.
   - Pulls the exact staging-verified image tag, executes `npx prisma migrate deploy`, rolls out application services, and runs the production health-check gate (`/health`, `/ready`, `/analytics/health`, `/`).
4. **`rollback` (`environment: production`):**
   - Triggered automatically when `deploy-production` fails (`needs.deploy-production.result == 'failure'`) or manually via `workflow_dispatch` with `rollback_tag`.
   - Re-deploys the last known-good tag (`inputs.rollback_tag || vars.PROD_LAST_KNOWN_GOOD_TAG`) and verifies `/health`, `/ready`, `/analytics/health`, and `/` recovery.

## 3. Branch Protection & Merge Policy

- Direct pushes to `main` are blocked; all changes land via Pull Request from `feat/*`, `fix/*`, or `chore/*` branches.
- Required status checks on `main`: `node-quality`, `node-tests`, `python-tests`, `security-scan`, and all 4 `docker-build` matrix entries.
- Secret scanning and dependency audit failures block merge immediately.
