# WorkSphere Repository Structure

This repository is organized as a **monorepo** managed by **npm workspaces** (for TypeScript/Node packages) alongside cleanly separated Python and infrastructure directories.

## Directory Map

| Path                         | Purpose                                                                                                                              |
| :--------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/`                  | Next.js App Router frontend application (5 role-specific layouts, forms, real-time UI).                                              |
| `apps/api/`                  | Primary Node.js/Express REST API and Socket.IO server. Owns auth, RBAC, tenant isolation, and business rules.                        |
| `apps/worker/`               | Dedicated BullMQ background worker and transactional outbox publisher for idempotent notifications, reminders, and workflow actions. |
| `apps/analytics/`            | Independently deployable Python 3 / FastAPI analytics service (`/v1/analytics/*`, `/health`, `/ready`).                              |
| `packages/shared-types/`     | Shared TypeScript types, role enums, and API error contracts consumed by `web`, `api`, and `worker` via `@worksphere/shared-types`.  |
| `packages/python-processor/` | Reusable streaming Python package for memory-bounded task-activity export processing (A05).                                          |
| `prisma/`                    | Single authoritative PostgreSQL Prisma schema, migrations, RLS SQL policies, and synthetic seed scripts.                             |
| `infra/`                     | Dockerfiles, Docker Compose overlays (local/staging/prod), reverse proxy configs, and backup/restore scripts.                        |
| `docs/`                      | Architecture docs, assessment READMEs, diagrams, Postman collections, incident RCAs, and handbook reference screenshots.             |
| `.github/`                   | GitHub governance (`CODEOWNERS`, PR/issue templates) and GitHub Actions CI/CD workflows (added in Milestone 7).                      |

## Root Configuration Files

| File                                   | Purpose                                                                                           |
| :------------------------------------- | :------------------------------------------------------------------------------------------------ |
| `package.json`                         | Defines npm workspaces and root quality scripts (`lint`, `format`, `typecheck`, `test`, `build`). |
| `tsconfig.base.json`                   | Strict shared TypeScript compiler settings inherited by all TS apps and packages.                 |
| `eslint.config.mjs`                    | ESLint v9 flat config enforcing TypeScript code quality rules across the monorepo.                |
| `.prettierrc.json` & `.prettierignore` | Deterministic code formatting rules (quotes, semicolons, line width, LF line endings).            |
| `.editorconfig`                        | Cross-IDE whitespace and indentation defaults (2 spaces for TS/JS/JSON, 4 spaces for Python).     |
| `pyproject.toml`                       | Unified Python linting/formatting (`ruff`) and testing (`pytest`) configuration.                  |
| `.env.example`                         | Safe, documented template of all environment variables with zero real secrets.                    |
| `.gitignore`                           | Prevents committing dependencies, build artifacts, logs, and real `.env` files.                   |
