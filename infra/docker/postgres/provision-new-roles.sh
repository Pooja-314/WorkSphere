#!/usr/bin/env bash
# =============================================================================
# WorkSphere Atomic Idempotent Role Provisioning & Security Audit Script
#
# - Wraps ALL role creation, REVOKE, GRANT, and fail-fast assertions inside a
#   single PostgreSQL transaction (BEGIN ... COMMIT). Any failure triggers
#   automatic ROLLBACK with zero partial role or privilege changes.
# - Passes credentials via inherited env vars + PostgreSQL 16 `\getenv`
#   (zero passwords on command-line argv or logs).
# - Inspects PUBLIC schema & database ACLs via `aclexplode()` (`grantee = 0`).
# - Supports `PROVISION_TEST_ROLLBACK=1` to prove rollback leaves zero partial state.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../../.." && pwd)"
cd "$REPO_ROOT"
set -a
# shellcheck disable=SC1091
source .env
set +a

# Validate required environment variables BEFORE connecting to PostgreSQL
: "${POSTGRES_DB:?POSTGRES_DB is required in .env}"
: "${POSTGRES_BOOTSTRAP_USER:?POSTGRES_BOOTSTRAP_USER is required in .env}"
: "${POSTGRES_APP_USER:?POSTGRES_APP_USER is required in .env}"
: "${POSTGRES_AUTHENTICATOR_USER:?POSTGRES_AUTHENTICATOR_USER is required in .env}"
: "${POSTGRES_AUTHENTICATOR_PASSWORD:?POSTGRES_AUTHENTICATOR_PASSWORD is required in .env}"
: "${POSTGRES_PLATFORM_AUDITOR_USER:?POSTGRES_PLATFORM_AUDITOR_USER is required in .env}"
: "${POSTGRES_PLATFORM_AUDITOR_PASSWORD:?POSTGRES_PLATFORM_AUDITOR_PASSWORD is required in .env}"

# Fail immediately if role names differ from the approved 6-role architecture
if [ "$POSTGRES_BOOTSTRAP_USER" != "worksphere_bootstrap" ] \
  || [ "$POSTGRES_APP_USER" != "worksphere_app" ] \
  || [ "$POSTGRES_AUTHENTICATOR_USER" != "worksphere_authenticator" ] \
  || [ "$POSTGRES_PLATFORM_AUDITOR_USER" != "worksphere_platform_auditor" ]; then
  echo "ERROR: Role name mismatch in .env. Expected worksphere_bootstrap, worksphere_app, worksphere_authenticator, worksphere_platform_auditor." >&2
  exit 1
fi

PROVISION_TEST_ROLLBACK="${PROVISION_TEST_ROLLBACK:-0}"
export PROVISION_TEST_ROLLBACK

# Inherit env vars without passing secret values on docker exec argv
docker exec -i \
  -e POSTGRES_DB \
  -e POSTGRES_APP_USER \
  -e POSTGRES_AUTHENTICATOR_USER \
  -e POSTGRES_AUTHENTICATOR_PASSWORD \
  -e POSTGRES_PLATFORM_AUDITOR_USER \
  -e POSTGRES_PLATFORM_AUDITOR_PASSWORD \
  -e PROVISION_TEST_ROLLBACK \
  worksphere-postgres \
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_BOOTSTRAP_USER" -d "$POSTGRES_DB" <<'EOSQL'
\getenv db_name POSTGRES_DB
\getenv app_user POSTGRES_APP_USER
\getenv auth_user POSTGRES_AUTHENTICATOR_USER
\getenv auth_password POSTGRES_AUTHENTICATOR_PASSWORD
\getenv auditor_user POSTGRES_PLATFORM_AUDITOR_USER
\getenv auditor_password POSTGRES_PLATFORM_AUDITOR_PASSWORD
\getenv test_rollback PROVISION_TEST_ROLLBACK

BEGIN;

-- 1. Idempotently create the 3 new roles if absent
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'worksphere_auth_definer') THEN
    CREATE ROLE worksphere_auth_definer
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION BYPASSRLS;
  END IF;
END
$$;

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'auth_user', :'auth_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'auth_user') \gexec

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'auditor_user', :'auditor_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'auditor_user') \gexec

-- 2. Lock down PUBLIC on database & public schema; grant explicit least-privilege access
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO :"app_user";
REVOKE CREATE ON SCHEMA public FROM :"app_user";

GRANT USAGE ON SCHEMA public TO worksphere_auth_definer;
REVOKE CREATE ON SCHEMA public FROM worksphere_auth_definer;

GRANT CONNECT ON DATABASE :"db_name" TO :"auth_user";
REVOKE ALL ON SCHEMA public FROM :"auth_user";

GRANT CONNECT ON DATABASE :"db_name" TO :"auditor_user";
GRANT USAGE ON SCHEMA public TO :"auditor_user";
REVOKE CREATE ON SCHEMA public FROM :"auditor_user";

-- 3. FAIL-FAST VALIDATION INSIDE THE SAME TRANSACTION (BEFORE COMMIT)
DO $$
DECLARE
  v_mismatch_count INT;
  v_membership_count INT;
  v_public_schema_privs INT;
  v_public_db_privs INT;
BEGIN
  -- 3a. Validate exact attributes of all 6 roles (preserve bootstrap's existing rolreplication; assert NOREPLICATION on all 5 others)
  WITH expected(rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin, rolinherit, rolreplication) AS (
    VALUES
      ('worksphere_bootstrap',        true,  true,  true,  true,  true,  true,  NULL::boolean),
      ('worksphere_admin',            false, false, false, false, true,  false, false),
      ('worksphere_app',              false, false, false, false, true,  false, false),
      ('worksphere_authenticator',    false, false, false, false, true,  false, false),
      ('worksphere_auth_definer',     false, true,  false, false, false, false, false),
      ('worksphere_platform_auditor', false, false, false, false, true,  false, false)
  )
  SELECT COUNT(*) INTO v_mismatch_count
  FROM expected e
  LEFT JOIN pg_roles r ON r.rolname = e.rolname
  WHERE r.rolname IS NULL
     OR r.rolsuper       IS DISTINCT FROM e.rolsuper
     OR r.rolbypassrls   IS DISTINCT FROM e.rolbypassrls
     OR r.rolcreatedb    IS DISTINCT FROM e.rolcreatedb
     OR r.rolcreaterole  IS DISTINCT FROM e.rolcreaterole
     OR r.rolcanlogin    IS DISTINCT FROM e.rolcanlogin
     OR r.rolinherit     IS DISTINCT FROM e.rolinherit
     OR (e.rolreplication IS NOT NULL AND r.rolreplication IS DISTINCT FROM e.rolreplication);

  IF v_mismatch_count <> 0 THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: % role(s) missing or have unexpected attributes', v_mismatch_count;
  END IF;

  -- 3b. Validate ZERO unexpected role memberships among worksphere_* roles
  SELECT COUNT(*) INTO v_membership_count
  FROM pg_auth_members am
  JOIN pg_roles r_parent ON r_parent.oid = am.roleid
  JOIN pg_roles r_member ON r_member.oid = am.member
  WHERE r_parent.rolname LIKE 'worksphere_%'
     OR r_member.rolname LIKE 'worksphere_%';

  IF v_membership_count <> 0 THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: % unexpected role membership(s) found', v_membership_count;
  END IF;

  -- 3c. Inspect PUBLIC (grantee OID 0) privileges on schema `public` via aclexplode()
  SELECT COUNT(*) INTO v_public_schema_privs
  FROM pg_namespace n
  CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
  WHERE n.nspname = 'public'
    AND a.grantee = 0
    AND a.privilege_type IN ('USAGE', 'CREATE');

  IF v_public_schema_privs <> 0 THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: PUBLIC (grantee=0) retains % privilege(s) on schema public', v_public_schema_privs;
  END IF;

  -- 3d. Inspect PUBLIC (grantee OID 0) CONNECT privilege on current database via aclexplode()
  SELECT COUNT(*) INTO v_public_db_privs
  FROM pg_database d
  CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
  WHERE d.datname = current_database()
    AND a.grantee = 0
    AND a.privilege_type = 'CONNECT';

  IF v_public_db_privs <> 0 THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: PUBLIC (grantee=0) retains CONNECT on database';
  END IF;

  -- 3e. Validate explicit schema `public` privileges for each role
  IF has_schema_privilege('worksphere_authenticator', 'public', 'USAGE')
     OR has_schema_privilege('worksphere_authenticator', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_authenticator must have NO privilege on schema public';
  END IF;
  IF NOT has_schema_privilege('worksphere_app', 'public', 'USAGE')
     OR has_schema_privilege('worksphere_app', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_app must have USAGE only on schema public';
  END IF;
  IF NOT has_schema_privilege('worksphere_auth_definer', 'public', 'USAGE')
     OR has_schema_privilege('worksphere_auth_definer', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_auth_definer must have USAGE only on schema public';
  END IF;
  IF NOT has_schema_privilege('worksphere_platform_auditor', 'public', 'USAGE')
     OR has_schema_privilege('worksphere_platform_auditor', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_platform_auditor must have USAGE only on schema public';
  END IF;
  IF NOT has_schema_privilege('worksphere_admin', 'public', 'USAGE')
     OR NOT has_schema_privilege('worksphere_admin', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_admin must retain USAGE and CREATE on schema public';
  END IF;

  -- 3f. Validate explicit database CONNECT privileges
  IF has_database_privilege('worksphere_auth_definer', current_database(), 'CONNECT') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_auth_definer must not have CONNECT on database';
  END IF;
  IF NOT has_database_privilege('worksphere_admin', current_database(), 'CONNECT')
     OR NOT has_database_privilege('worksphere_app', current_database(), 'CONNECT')
     OR NOT has_database_privilege('worksphere_authenticator', current_database(), 'CONNECT')
     OR NOT has_database_privilege('worksphere_platform_auditor', current_database(), 'CONNECT') THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: expected LOGIN role missing CONNECT on database';
  END IF;
END
$$;

-- Optional rollback drill: emit an unambiguous exception signature before COMMIT
SELECT set_config('app.test_rollback', :'test_rollback', true);
DO $$
BEGIN
  IF current_setting('app.test_rollback', true) = '1' THEN
    RAISE EXCEPTION 'WORKSPHERE_INTENTIONAL_ROLLBACK_DRILL';
  END IF;
END
$$;

COMMIT;

-- 4. Post-commit read-only audit queries (run ONLY after successful COMMIT)
SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin, rolinherit, rolreplication
FROM pg_roles
WHERE rolname IN (
  'worksphere_bootstrap', 'worksphere_admin', 'worksphere_app',
  'worksphere_authenticator', 'worksphere_auth_definer', 'worksphere_platform_auditor'
)
ORDER BY rolname;

SELECT
  r.rolname,
  has_database_privilege(r.rolname, current_database(), 'CONNECT') AS db_connect,
  has_schema_privilege(r.rolname, 'public', 'USAGE') AS public_usage,
  has_schema_privilege(r.rolname, 'public', 'CREATE') AS public_create
FROM pg_roles r
WHERE r.rolname IN (
  'worksphere_admin', 'worksphere_app', 'worksphere_authenticator',
  'worksphere_auth_definer', 'worksphere_platform_auditor'
)
ORDER BY r.rolname;

SELECT
  n.nspname,
  a.grantee,
  a.privilege_type
FROM pg_namespace n
CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
WHERE n.nspname = 'public' AND a.grantee = 0;
EOSQL
