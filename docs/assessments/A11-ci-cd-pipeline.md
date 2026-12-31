# Assessment 11 — CI/CD Pipeline & Automated Release Governance

## 1. Continuous Integration (`.github/workflows/ci.yml`)

Triggered on every `push` and `pull_request` targeting `main` and `feat/**`, with minimal `contents: read` permissions and per-ref concurrency cancellation (`cancel-in-progress: true`).

### Pipeline Jobs

| Job             | Dependencies                   | Gates Enforced                                                                                                                                                                                           |
| --------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node-quality`  | —                              | `npm ci`, `npm run prisma:validate`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build`                                                                                        |
| `node-tests`    | —                              | Ephemeral PostgreSQL 16 + Redis 7 service containers, `01-init-roles.sh`, `prisma migrate deploy`, `02-apply-definer-ownership.sql`, `db:seed`, `test:db`, worker tests, API tests, Web Vitest/RTL tests |
| `python-tests`  | —                              | Python 3.12, installs `packages/python-processor` and `apps/analytics`, `ruff check`, `pip-audit`, `pytest` for both suites                                                                              |
| `security-scan` | —                              | `npm audit --audit-level=high`, regex secret-pattern scan across tracked files, Hadolint error-gate on all 5 Dockerfiles, actionlint, ShellCheck                                                         |
| `docker-build`  | `node-quality`, `python-tests` | Matrix BuildKit builds (`api`, `worker`, `analytics`, `web`, `migrate`) with `NEXT_PUBLIC_*` build args and GitHub Actions layer caching (`cache-from: type=gha`, `mode=max`)                            |
| `e2e-tests`     | `node-quality`, `python-tests` | Live PostgreSQL 16 + Redis 7 + MinIO + API + Worker + FastAPI + Next.js production server, Playwright Chromium E2E suite (16 tests), HTML report artifact upload                                         |

### Ephemeral Credential Isolation in CI

`node-tests` generates fresh random role passwords and cryptographic keys at runtime using `openssl rand -hex`, registers every generated secret with `::add-mask::`, and runs the real 6-role PostgreSQL bootstrap (`01-init-roles.sh`) and ownership assertion script (`02-apply-definer-ownership.sql`). Zero static secrets exist in workflow files.

## 2. Continuous Delivery & Release Pipeline (`.github/workflows/release.yml`)

Triggered on semantic version tags (`v*.*.*`) or manual `workflow_dispatch` (with an optional extra `release_tag`, or `rollback_tag` for recovery).

### Release Stages

1. **`preflight`:** validates the tags and requires a successful `ci.yml` push run for this exact commit. Every other job depends on it.
2. **`publish-images`:** builds and pushes five images (`api`, `worker`, `analytics`, `web`, `migrate`), tagged with the release name and `sha-<commit>`. Deployments use only the `sha-<commit>` tag.
3. **`deploy-staging` (`environment: staging`):** checks and migrates the database, rolls out, and probes `/health`, `/ready`, `/analytics/health` and `/`. Production waits for its success.
4. **`deploy-production` (`environment: production`):** the same after a verified backup. Manual approval depends on the reviewers set on the GitHub environment.
5. **`rollback` (`environment: production`):** runs by hand with `rollback_tag`, or by itself when the new version had started and then failed.

Steps, settings and scripts are described in [A14](A14-production-deployment.md). `tests/integration/release-safety.integration.test.ts` runs the scripts with stand-in `docker` and `ssh` programs.

## 3. Branch Protection & Merge Policy

- Direct pushes to `main` are blocked; all changes land via Pull Request from `feat/*`, `fix/*`, or `chore/*` branches.
- Required status checks on `main`: `node-quality`, `node-tests`, `python-tests`, `security-scan`, and all 5 `docker-build` matrix entries.
- Secret scanning and dependency audit failures block merge immediately.
