# WorkSphere

**Multi-Tenant Project Management & Workflow Automation Platform**

WorkSphere is an enterprise-oriented SaaS platform enabling multiple organizations to manage teams, projects, milestones, tasks, subtasks, workflow automation rules, notifications, real-time updates, audit logs, and delivery analytics with strict multi-tenant data isolation.

## Architecture Overview

- **Frontend (`apps/web`):** Next.js App Router, React, TypeScript, Tailwind CSS, TanStack Query, Zod
- **Core API (`apps/api`):** Node.js, Express.js, TypeScript, Prisma ORM, Socket.IO
- **Background Worker (`apps/worker`):** Node.js, BullMQ, transactional outbox relay
- **Analytics Service (`apps/analytics`):** Python 3, FastAPI, Pydantic
- **Streaming Processor (`packages/python-processor`):** Reusable memory-bounded Python package
- **Data & Messaging:** PostgreSQL (with Row-Level Security), Redis, MinIO (S3-compatible), Mailpit (SMTP)

## Prerequisites

- Node.js `>= 20.x` & npm `>= 10.x`
- Python `>= 3.11`
- Git `>= 2.30`
- Docker Desktop (with Docker Compose v2) — required from Milestone 1 onward

## Local Setup (Milestone 0)

```bash
# 1. Install workspace dev dependencies
npm install

# 2. Copy environment template (never commit .env)
cp .env.example .env

# 3. Run root validation checks
npm run lint
npm run format:check
npm run typecheck
```

## Repository Structure

See [docs/architecture/repository-structure.md](docs/architecture/repository-structure.md) for a complete explanation of every directory and configuration file.

## Git & Collaboration Standards (Assessment 10)

See [docs/assessments/A10-git-collaboration.md](docs/assessments/A10-git-collaboration.md) for branching strategy, Conventional Commits, PR checklists, and branch protection rules.

## Incremental Milestones

- **M0:** Repository scaffold, npm workspaces, linters/formatters, Git governance _(Current)_
- **M1:** PostgreSQL schema, Prisma migrations, RLS policies, Auth & RBAC (A03, A04)
- **M2:** Express core REST API, optimistic locking, transactional activity history (A02, Capstone)
- **M3:** Python streaming processor & FastAPI analytics service (A05, A06)
- **M4:** Socket.IO, BullMQ outbox/worker, email/storage/webhook/sandbox payment adapters (A07, A08)
- **M5:** Next.js App Router UI for all 5 roles (A01)
- **M6:** Docker multi-stage builds & OpenAPI/Postman docs (A09, A13)
- **M7:** Full test pyramid, Playwright E2E, GitHub Actions CI/CD (A11, A12)
- **M8:** Production deployment & 6 incident response drills (A14, A15)
