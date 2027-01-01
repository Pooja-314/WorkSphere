-- =============================================================================
-- WorkSphere Managed PostgreSQL (Supabase) Role Bootstrap Script
--
-- Purpose:
--   Idempotently initializes WorkSphere's least-privilege non-superuser,
--   NOBYPASSRLS roles on managed PostgreSQL providers (e.g., Supabase Free)
--   where SUPERUSER is unavailable and `CREATE ROLE ... BYPASSRLS` is
--   restricted by the provider.
--
-- Security:
--   Accepts ONLY precomputed PostgreSQL SCRAM-SHA-256 verifiers generated
--   offline via `scripts/generate-pg-scram.mjs`. Plaintext passwords are
--   rejected fail-closed and never transmitted in SQL or logged by Postgres.
--
-- Execution:
--   Run BEFORE `npx prisma migrate deploy`, connected as the managed
--   provider's `postgres` role via psql (without `-a`, `-e`, or shell `set -x`):
--
--     psql -v ON_ERROR_STOP=1 "$SUPABASE_POSTGRES_DIRECT_URL" \
--       -f infra/docker/postgres/managed/01-init-roles-supabase.sql
--
-- Required environment variables (SCRAM-SHA-256 verifiers; set locally only):
--   POSTGRES_ADMIN_SCRAM_HASH
--   POSTGRES_APP_SCRAM_HASH
--   POSTGRES_AUTHENTICATOR_SCRAM_HASH
--   POSTGRES_PLATFORM_AUDITOR_SCRAM_HASH
-- =============================================================================

\getenv admin_scram_hash POSTGRES_ADMIN_SCRAM_HASH
\getenv app_scram_hash POSTGRES_APP_SCRAM_HASH
\getenv auth_scram_hash POSTGRES_AUTHENTICATOR_SCRAM_HASH
\getenv auditor_scram_hash POSTGRES_PLATFORM_AUDITOR_SCRAM_HASH

BEGIN;

-- Store SCRAM-SHA-256 verifiers strictly transaction-locally (cleared at COMMIT).
-- Emit only non-sensitive booleans so verifier strings are never printed.
SELECT
  pg_catalog.length(pg_catalog.set_config('worksphere.init_admin_scram', :'admin_scram_hash', true)) > 0
    AS admin_scram_staged,
  pg_catalog.length(pg_catalog.set_config('worksphere.init_app_scram', :'app_scram_hash', true)) > 0
    AS app_scram_staged,
  pg_catalog.length(pg_catalog.set_config('worksphere.init_auth_scram', :'auth_scram_hash', true)) > 0
    AS auth_scram_staged,
  pg_catalog.length(pg_catalog.set_config('worksphere.init_auditor_scram', :'auditor_scram_hash', true)) > 0
    AS auditor_scram_staged;

-- Immediately clear psql client-side verifier variables
\unset admin_scram_hash
\unset app_scram_hash
\unset auth_scram_hash
\unset auditor_scram_hash

-- 1. Idempotently create/harden the 4 non-superuser, NOBYPASSRLS login roles
--    using precomputed SCRAM-SHA-256 verifiers, plus the NOLOGIN, NOBYPASSRLS
--    `worksphere_auth_definer` placeholder role required by Migration 0002.
DO $$
DECLARE
  v_role RECORD;
  v_scram_pattern CONSTANT TEXT :=
    '^SCRAM-SHA-256\$[1-9][0-9]*:[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$';
BEGIN
  FOR v_role IN
    SELECT * FROM (VALUES
      ('worksphere_admin', pg_catalog.current_setting('worksphere.init_admin_scram', true)),
      ('worksphere_app', pg_catalog.current_setting('worksphere.init_app_scram', true)),
      ('worksphere_authenticator', pg_catalog.current_setting('worksphere.init_auth_scram', true)),
      ('worksphere_platform_auditor', pg_catalog.current_setting('worksphere.init_auditor_scram', true))
    ) AS t(role_name, scram_hash)
  LOOP
    IF v_role.scram_hash IS NULL OR v_role.scram_hash = '' THEN
      RAISE EXCEPTION 'Missing required SCRAM-SHA-256 verifier environment variable for role %', v_role.role_name;
    END IF;

    -- Fail closed on plaintext passwords or malformed verifiers (never echo the supplied value)
    IF v_role.scram_hash !~ v_scram_pattern THEN
      RAISE EXCEPTION 'Invalid SCRAM-SHA-256 verifier format for role % (plaintext passwords are rejected)', v_role.role_name;
    END IF;

    -- PostgreSQL stores a valid SCRAM-SHA-256$... verifier verbatim in pg_authid.rolpassword
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role.role_name) THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
        v_role.role_name,
        v_role.scram_hash
      );
    ELSE
      EXECUTE pg_catalog.format(
        'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
        v_role.role_name,
        v_role.scram_hash
      );
    END IF;
  END LOOP;

  -- Placeholder role for Migration 0002 compatibility (NOLOGIN, NOBYPASSRLS, zero extra privileges)
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'worksphere_auth_definer') THEN
    CREATE ROLE worksphere_auth_definer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE worksphere_auth_definer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Allow managed `postgres` role to administer objects created by `worksphere_admin`
-- with explicit PG 17 membership options (worksphere_admin has NOINHERIT and gains
-- zero privileges from `postgres`).
GRANT worksphere_admin TO postgres WITH INHERIT TRUE, SET TRUE;

-- 2. Lock down unnecessary PUBLIC CREATE on public schema (preserve Supabase's
--    database-level PUBLIC CONNECT/TEMPORARY and public schema PUBLIC USAGE)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 3. Explicit least-privilege database and schema grants
-- worksphere_admin: migration/DDL owner role (creates tables + `private` schema)
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE postgres TO worksphere_admin;
GRANT USAGE, CREATE ON SCHEMA public TO worksphere_admin;

-- worksphere_app: tenant-scoped runtime DML role (NOBYPASSRLS; RLS enforced)
GRANT CONNECT ON DATABASE postgres TO worksphere_app;
GRANT USAGE ON SCHEMA public TO worksphere_app;
REVOKE CREATE ON SCHEMA public FROM worksphere_app;

-- worksphere_authenticator: CONNECT only; zero table/sequence grants in public
GRANT CONNECT ON DATABASE postgres TO worksphere_authenticator;
REVOKE ALL ON SCHEMA public FROM worksphere_authenticator;

-- worksphere_platform_auditor: CONNECT + USAGE on public (no CREATE, no DML)
GRANT CONNECT ON DATABASE postgres TO worksphere_platform_auditor;
GRANT USAGE ON SCHEMA public TO worksphere_platform_auditor;
REVOKE CREATE ON SCHEMA public FROM worksphere_platform_auditor;

-- 4. Default DML privileges for tables/sequences created by worksphere_admin
ALTER DEFAULT PRIVILEGES FOR ROLE worksphere_admin IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO worksphere_app;

ALTER DEFAULT PRIVILEGES FOR ROLE worksphere_admin IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO worksphere_app;

COMMIT;
