#!/bin/sh
# =============================================================================
# WorkSphere PostgreSQL Bootstrap Script (Runs ONLY on initial empty volume)
#
# Uses PostgreSQL 16 psql `\getenv` so NO passwords ever appear in command-line
# arguments (/proc/<pid>/cmdline) or logs.
# =============================================================================
set -eu

: "${POSTGRES_DB:?POSTGRES_DB is required}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${POSTGRES_ADMIN_USER:?POSTGRES_ADMIN_USER is required}"
: "${POSTGRES_ADMIN_PASSWORD:?POSTGRES_ADMIN_PASSWORD is required}"
: "${POSTGRES_APP_USER:?POSTGRES_APP_USER is required}"
: "${POSTGRES_APP_PASSWORD:?POSTGRES_APP_PASSWORD is required}"
: "${POSTGRES_AUTHENTICATOR_USER:?POSTGRES_AUTHENTICATOR_USER is required}"
: "${POSTGRES_AUTHENTICATOR_PASSWORD:?POSTGRES_AUTHENTICATOR_PASSWORD is required}"
: "${POSTGRES_PLATFORM_AUDITOR_USER:?POSTGRES_PLATFORM_AUDITOR_USER is required}"
: "${POSTGRES_PLATFORM_AUDITOR_PASSWORD:?POSTGRES_PLATFORM_AUDITOR_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'EOSQL'
\getenv db_name POSTGRES_DB
\getenv admin_user POSTGRES_ADMIN_USER
\getenv admin_password POSTGRES_ADMIN_PASSWORD
\getenv app_user POSTGRES_APP_USER
\getenv app_password POSTGRES_APP_PASSWORD
\getenv auth_user POSTGRES_AUTHENTICATOR_USER
\getenv auth_password POSTGRES_AUTHENTICATOR_PASSWORD
\getenv auditor_user POSTGRES_PLATFORM_AUDITOR_USER
\getenv auditor_password POSTGRES_PLATFORM_AUDITOR_PASSWORD

-- 1. Create 5 non-superuser roles (worksphere_bootstrap is already POSTGRES_USER)
CREATE ROLE :"admin_user"
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  PASSWORD :'admin_password';

CREATE ROLE :"app_user"
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_password';

CREATE ROLE :"auth_user"
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  PASSWORD :'auth_password';

CREATE ROLE worksphere_auth_definer
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION BYPASSRLS;

CREATE ROLE :"auditor_user"
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  PASSWORD :'auditor_password';

-- 2. Transfer database and public schema ownership to migration role
ALTER DATABASE :"db_name" OWNER TO :"admin_user";
ALTER SCHEMA public OWNER TO :"admin_user";

-- 3. Lock down default PUBLIC privileges (including USAGE on public)
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- 4. Explicit database & schema privileges
GRANT ALL PRIVILEGES ON DATABASE :"db_name" TO :"admin_user";
GRANT ALL PRIVILEGES ON SCHEMA public TO :"admin_user";

GRANT CONNECT ON DATABASE :"db_name" TO :"app_user";
GRANT USAGE ON SCHEMA public TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_user";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";

-- worksphere_auth_definer: USAGE on public ONLY (no CREATE)
GRANT USAGE ON SCHEMA public TO worksphere_auth_definer;

-- worksphere_authenticator: CONNECT only; NO USAGE on public
GRANT CONNECT ON DATABASE :"db_name" TO :"auth_user";

-- worksphere_platform_auditor: CONNECT + USAGE on public (no CREATE)
GRANT CONNECT ON DATABASE :"db_name" TO :"auditor_user";
GRANT USAGE ON SCHEMA public TO :"auditor_user";

-- 5. Default DML privileges for future tables/sequences created by worksphere_admin
ALTER DEFAULT PRIVILEGES FOR ROLE :"admin_user" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_user";

ALTER DEFAULT PRIVILEGES FOR ROLE :"admin_user" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_user";
EOSQL

echo "WorkSphere PostgreSQL 6-role architecture initialized successfully."
