-- =============================================================================
-- WorkSphere Managed PostgreSQL (Neon) Role Bootstrap Script
--
-- Purpose:
--   Idempotently initializes WorkSphere's least-privilege non-superuser,
--   NOBYPASSRLS roles on Neon PostgreSQL (`neondb`, owner `neondb_owner`).
--
-- Neon Control-Plane Requirement:
--   Neon's PostgreSQL extension hooks CREATE/ALTER ROLE and explicitly rejects
--   precomputed SCRAM-SHA-256 or MD5 hashes ("Neon only supports being given
--   plaintext passwords"). Therefore, this Neon-specific script accepts
--   cryptographically random printable-ASCII passwords generated offline via
--   `node scripts/generate-pg-scram.mjs --generate-password` and passes them
--   exclusively via process-local environment variables (`\getenv`), transaction-
--   local GUCs (boolean-only SELECT output), and immediate `\unset`.
--
-- Execution:
--   Run BEFORE `npx prisma migrate deploy`, connected as `neondb_owner` via
--   the Neon DIRECT connection string (without `-a`, `-e`, or shell `set -x`):
--
--     psql -v ON_ERROR_STOP=1 "$NEON_OWNER_DIRECT_URL" \
--       -f infra/docker/postgres/managed/01-init-roles-neon.sql
--
-- Required environment variables (set in local PowerShell/shell memory only):
--   POSTGRES_ADMIN_PASSWORD
--   POSTGRES_APP_PASSWORD
--   POSTGRES_AUTHENTICATOR_PASSWORD
--   POSTGRES_PLATFORM_AUDITOR_PASSWORD
-- =============================================================================

\getenv admin_password POSTGRES_ADMIN_PASSWORD
\getenv app_password POSTGRES_APP_PASSWORD
\getenv auth_password POSTGRES_AUTHENTICATOR_PASSWORD
\getenv auditor_password POSTGRES_PLATFORM_AUDITOR_PASSWORD

-- Fail fast with a clear non-zero exit (ON_ERROR_STOP=1) if any required env var
-- is unset in the calling shell (prevents cryptic `syntax error at or near ":"`).
\if :{?admin_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'Required environment variable POSTGRES_ADMIN_PASSWORD is not set'; END $$;
\endif
\if :{?app_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'Required environment variable POSTGRES_APP_PASSWORD is not set'; END $$;
\endif
\if :{?auth_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'Required environment variable POSTGRES_AUTHENTICATOR_PASSWORD is not set'; END $$;
\endif
\if :{?auditor_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'Required environment variable POSTGRES_PLATFORM_AUDITOR_PASSWORD is not set'; END $$;
\endif

BEGIN;

-- Store passwords strictly transaction-locally (cleared automatically at COMMIT/ROLLBACK).
-- Emit only non-sensitive booleans so plaintext passwords are never printed to stdout.
SELECT
  pg_catalog.length(pg_catalog.set_config('worksphere.init_admin_pw', :'admin_password', true)) > 0
    AS admin_pw_staged,
  pg_catalog.length(pg_catalog.set_config('worksphere.init_app_pw', :'app_password', true)) > 0
    AS app_pw_staged,
  pg_catalog.length(pg_catalog.set_config('worksphere.init_auth_pw', :'auth_password', true)) > 0
    AS auth_pw_staged,
  pg_catalog.length(pg_catalog.set_config('worksphere.init_auditor_pw', :'auditor_password', true)) > 0
    AS auditor_pw_staged;

-- Immediately clear psql client-side password variables
\unset admin_password
\unset app_password
\unset auth_password
\unset auditor_password

-- 1. Idempotently create/harden the 4 non-superuser, NOBYPASSRLS login roles
--    plus the NOLOGIN, NOBYPASSRLS `worksphere_auth_definer` placeholder role
--    required by Migration 0002.
DO $$
DECLARE
  v_role RECORD;
BEGIN
  FOR v_role IN
    SELECT * FROM (VALUES
      ('worksphere_admin', pg_catalog.current_setting('worksphere.init_admin_pw', true)),
      ('worksphere_app', pg_catalog.current_setting('worksphere.init_app_pw', true)),
      ('worksphere_authenticator', pg_catalog.current_setting('worksphere.init_auth_pw', true)),
      ('worksphere_platform_auditor', pg_catalog.current_setting('worksphere.init_auditor_pw', true))
    ) AS t(role_name, role_pw)
  LOOP
    IF v_role.role_pw IS NULL OR pg_catalog.length(v_role.role_pw) < 16 THEN
      RAISE EXCEPTION 'Missing or too-short password environment variable for role % (min 16 chars)', v_role.role_name;
    END IF;

    -- Enforce printable non-whitespace ASCII (avoids SASLprep ambiguity) and reject precomputed hashes
    IF v_role.role_pw !~ '^[!-~]+$' OR v_role.role_pw ~ '^SCRAM-SHA-256\$' THEN
      RAISE EXCEPTION 'Invalid password format for role % (Neon requires printable-ASCII plaintext passwords)', v_role.role_name;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role.role_name) THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
        v_role.role_name,
        v_role.role_pw
      );
    ELSE
      EXECUTE pg_catalog.format(
        'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
        v_role.role_name,
        v_role.role_pw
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

-- Allow managed `neondb_owner` role to administer objects created by `worksphere_admin`
-- (worksphere_admin has NOINHERIT and gains zero privileges from `neondb_owner`).
GRANT worksphere_admin TO neondb_owner WITH INHERIT TRUE, SET TRUE;

-- 2. Lock down PUBLIC CREATE on public schema
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 3. Explicit least-privilege database and schema grants on `neondb`
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE neondb TO worksphere_admin;
GRANT USAGE, CREATE ON SCHEMA public TO worksphere_admin;

GRANT CONNECT ON DATABASE neondb TO worksphere_app;
GRANT USAGE ON SCHEMA public TO worksphere_app;
REVOKE CREATE ON SCHEMA public FROM worksphere_app;

GRANT CONNECT ON DATABASE neondb TO worksphere_authenticator;
REVOKE ALL ON SCHEMA public FROM worksphere_authenticator;

GRANT CONNECT ON DATABASE neondb TO worksphere_platform_auditor;
GRANT USAGE ON SCHEMA public TO worksphere_platform_auditor;
REVOKE CREATE ON SCHEMA public FROM worksphere_platform_auditor;

-- 4. Default DML privileges for tables/sequences created by worksphere_admin
ALTER DEFAULT PRIVILEGES FOR ROLE worksphere_admin IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO worksphere_app;

ALTER DEFAULT PRIVILEGES FOR ROLE worksphere_admin IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO worksphere_app;

COMMIT;
