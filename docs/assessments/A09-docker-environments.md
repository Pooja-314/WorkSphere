# Assessment 09 — Docker Containerization & Multi-Environment Isolation

## 1. Containerization Strategy

WorkSphere ships four production-hardened, multi-stage Docker images built from the repository root context so shared workspace packages (`packages/shared-types`, `packages/python-processor`) compile deterministically alongside their consuming services:

| Service     | Dockerfile                  | Base Images (Builder → Runtime)         | Runtime User | Port   | Healthcheck Target                     |
| ----------- | --------------------------- | --------------------------------------- | ------------ | ------ | -------------------------------------- |
| `api`       | `apps/api/Dockerfile`       | `node:22-alpine` → `node:22-alpine`     | `worksphere` | `4000` | `GET http://127.0.0.1:4000/health`     |
| `worker`    | `apps/worker/Dockerfile`    | `node:22-alpine` → `node:22-alpine`     | `worksphere` | —      | `pgrep -f "apps/worker/dist/index.js"` |
| `analytics` | `apps/analytics/Dockerfile` | `python:3.12-slim` → `python:3.12-slim` | `worksphere` | `8000` | `GET http://127.0.0.1:8000/health`     |
| `web`       | `apps/web/Dockerfile`       | `node:22-alpine` → `node:22-alpine`     | `worksphere` | `3000` | `GET http://127.0.0.1:3000/`           |

### Image Hardening Controls

- **Multi-Stage Builds:** TypeScript compilers, C/C++ build toolchains (`python3`, `make`, `g++` for `argon2`), and `devDependencies` are discarded via `npm prune --omit=dev` or isolated in the `builder` stage before copying artifacts into `runner`.
- **Non-Root Execution:** Every runtime image creates a dedicated system group and user (`worksphere`, UID/GID `1001`), applies `--chown=worksphere:worksphere` on copied artifacts, and switches to `USER worksphere`.
- **No-New-Privileges:** All services in `infra/docker/docker-compose.yml` declare `security_opt: [no-new-privileges:true]`.
- **Next.js Standalone Output:** `apps/web/Dockerfile` copies only `.next/standalone`, `.next/static`, and `public/`, minimizing attack surface and image size.
- **Python Virtualenv Isolation:** `apps/analytics/Dockerfile` installs `packages/python-processor` and `apps/analytics` into `/opt/venv` in the builder stage and copies only `/opt/venv` and `/app/app` into the slim runtime image.

## 2. Environment Separation & Compose Files

WorkSphere separates local developer infrastructure from the full-stack production-like deployment topology:

1. **Local Development (`infra/docker/docker-compose.local.yml`):**
   - Runs PostgreSQL 16, Redis 7 (`--appendonly yes`), Mailpit (`1025/8025`), and MinIO (`9000/9001`) bound strictly to `127.0.0.1` so `api`, `worker`, `analytics`, and `web` can run with hot-reload on the host.
2. **Full-Stack Production-Like Compose (`infra/docker/docker-compose.yml`):**
   - Unites all 9 services (`postgres`, `redis`, `minio`, `mailpit`, `api`, `worker`, `analytics`, `web`, `caddy`) across four isolated Docker bridge networks.

### Network Segmentation (`infra/docker/docker-compose.yml`)

| Network             | `internal` | Connected Services                                                    | Purpose                                                                      |
| ------------------- | ---------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `worksphere_edge`   | `false`    | `caddy`, `web`                                                        | Public HTTPS ingress (ports `80`/`443` on Caddy only)                        |
| `worksphere_app`    | `true`     | `caddy`, `web`, `api`, `worker`, `analytics`                          | Internal east-west application traffic (no external egress)                  |
| `worksphere_data`   | `true`     | `api`, `worker`, `analytics`, `postgres`, `redis`, `minio`, `mailpit` | Isolated data plane — zero host port bindings                                |
| `worksphere_egress` | `false`    | `api`, `worker`                                                       | Controlled outbound-only egress for external S3/R2, SMTP, and HTTPS webhooks |

### Persistent Volumes & Restart Policies

- **Volumes:** `worksphere_pgdata`, `worksphere_redisdata`, `worksphere_miniodata`, `worksphere_caddy_data`, `worksphere_caddy_config`.
- **Restart Policy:** `restart: unless-stopped` across all stateful and stateless services.
- **Startup Ordering:** Application containers declare `depends_on` with `condition: service_healthy` so `api`, `worker`, `analytics`, and `web` wait until PostgreSQL, Redis, MinIO, and upstream health checks pass.

## 3. Secret & Configuration Hygiene

- Zero secrets or default passwords are hardcoded in any Dockerfile or Compose manifest.
- Every sensitive variable in `infra/docker/docker-compose.yml` uses mandatory interpolation syntax (`${VAR:?VAR must be set}`), causing Compose to fail fast before container startup if a required credential is omitted.
- Both `apps/api/src/config/env.ts` and `apps/worker/src/config/env.ts` reject privileged PostgreSQL roles (`worksphere_bootstrap`, `worksphere_admin`, `worksphere_auth_definer`, `postgres`), reject placeholder secrets (`replace_with...`), and require `COOKIE_SECURE=true` and `WEBHOOK_ENCRYPTION_KEYS` when `NODE_ENV=production`.

## 4. Verification Commands

```bash
# Validate Compose syntax and variable interpolation schema
docker compose -f infra/docker/docker-compose.yml config --quiet

# Build all 4 multi-stage images locally with BuildKit
DOCKER_BUILDKIT=1 docker build -f apps/api/Dockerfile -t worksphere/api:local .
DOCKER_BUILDKIT=1 docker build -f apps/worker/Dockerfile -t worksphere/worker:local .
DOCKER_BUILDKIT=1 docker build -f apps/analytics/Dockerfile -t worksphere/analytics:local .
DOCKER_BUILDKIT=1 docker build -f apps/web/Dockerfile -t worksphere/web:local .
```
