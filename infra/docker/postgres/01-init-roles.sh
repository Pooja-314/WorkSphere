#!/bin/sh
# =============================================================================
# WorkSphere PostgreSQL Bootstrap Script (Runs ONLY on initial empty volume)
#
# IMPORTANT: Docker's official postgres image executes scripts inside
# /docker-entrypoint-initdb.d/ ONLY once when PGDATA is empty on first startup.
# Subsequent container restarts do NOT re-run this script. To re-run locally,
# recreate the volume with `docker compose ... down -v`. Ongoing schema/policy
# changes after bootstrap belong in versioned Prisma migrations.
#
# Role Separation:
#   - worksphere_bootstrap (POSTGRES_USER): Initial superuser, init-only.
#   - worksphere_admin     (DATABASE_MIGRATION_URL): Non-superuser DDL/migration owner.
#   - worksphere_app       (DATABASE_URL): Non-superuser, NOBYPASSRLS runtime DML role.
# =============================================================================
set -eu

: "${POSTGRES_DB:?POSTGRES_DB is required}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${POSTGRES_ADMIN_USER:?POSTGRES_ADMIN_USER is required}"
: "${POSTGRES_ADMIN_PASSWORD:?POSTGRES_ADMIN_PASSWORD is required}"
: "${POSTGRES_APP_USER:?POSTGRES_APP_USER is required}"
: "${POSTGRES_APP_PASSWORD:?POSTGRES_APP_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=db_name="$POSTGRES_DB" \
  --set=admin_user="$POSTGRES_ADMIN_USER" \
  --set=admin_password="$POSTGRES_ADMIN_PASSWORD" \
  --set=app_user="$POSTGRES_APP_USER" \
  --set=app_password="$POSTGRES_APP_PASSWORD" <<'EOSQL'
-- 1. Create non-superuser migration/DDL owner role
CREATE ROLE :"admin_user"
  LOGIN
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT
  NOREPLICATION
  NOBYPASSRLS
  PASSWORD :'admin_password';

-- 2. Create non-superuser, NOBYPASSRLS application runtime role
CREATE ROLE :"app_user"
  LOGIN
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOINHERIT
  NOREPLICATION
  NOBYPASSRLS
  PASSWORD :'app_password';

-- 3. Transfer database and public schema ownership to migration role
ALTER DATABASE :"db_name" OWNER TO :"admin_user";
ALTER SCHEMA public OWNER TO :"admin_user";

-- 4. Lock down default PUBLIC privileges
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 5. Grant explicit privileges to migration role and least-privilege DML to app role
GRANT ALL PRIVILEGES ON DATABASE :"db_name" TO :"admin_user";
GRANT ALL PRIVILEGES ON SCHEMA public TO :"admin_user";

GRANT CONNECT ON DATABASE :"db_name" TO :"app_user";
GRANT USAGE ON SCHEMA public TO :"app_user";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_user";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_user";

-- 6. Automatically grant DML privileges on FUTURE tables/sequences created by worksphere_admin
ALTER DEFAULT PRIVILEGES FOR ROLE :"admin_user" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_user";

ALTER DEFAULT PRIVILEGES FOR ROLE :"admin_user" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_user";
EOSQL

echo "WorkSphere PostgreSQL roles initialized successfully (bootstrap, admin, app)."
