# Prisma Schema & Migrations (`prisma`)

Authoritative PostgreSQL database schema, versioned migrations, PostgreSQL Row-Level Security (RLS) SQL policies, and synthetic seed scripts (Assessment 03).

- **Status:** Milestone 0 scaffold (implementation begins in Milestone 1).
- **Database Role Separation:**
  - `DATABASE_URL` uses a least-privilege non-superuser role (`worksphere_app`) at runtime so PostgreSQL Row-Level Security (RLS) policies are enforced on every tenant query.
  - `DATABASE_MIGRATION_URL` is strictly restricted to Prisma CLI migrations and schema/RLS DDL (`directUrl` / migration scripts) and must **never** be referenced by normal application runtime code (`apps/api`, `apps/worker`).
