-- =============================================================================
-- WorkSphere Managed PostgreSQL (Supabase) Post-Migration Security Hardening
--
-- Purpose:
--   Executed ONCE as the managed `postgres` role AFTER `npx prisma migrate deploy`
--   runs as `worksphere_admin`.
--
-- Security Model on Managed Postgres (No SUPERUSER):
--   - Runtime roles (`worksphere_app`, `worksphere_authenticator`,
--     `worksphere_platform_auditor`), `worksphere_admin`, and the placeholder
--     `worksphere_auth_definer` role are strictly `NOSUPERUSER NOBYPASSRLS`.
--   - All tenant-scoped tables enforce `ENABLE ROW LEVEL SECURITY` AND
--     `FORCE ROW LEVEL SECURITY`.
--   - `public.platform_audit_logs` enforces table-level role separation
--     (INSERT-only for `worksphere_app`; SELECT-only for
--     `worksphere_platform_auditor`).
--   - Because managed providers do not permit `CREATE ROLE ... BYPASSRLS`,
--     the 8 audited read-only `private.*` SECURITY DEFINER functions are owned
--     by Supabase's `postgres` role (which has `BYPASSRLS`), with:
--       * Exact `SET search_path = pg_catalog` on every function
--       * `REVOKE ALL` from `PUBLIC` and all unauthorized roles
--       * Narrow `EXECUTE` grants strictly to `worksphere_authenticator` (3 auth
--         lookup functions) or `worksphere_app` (5 RLS/discovery helpers)
--   - Application runtime code (`apps/api`, `apps/worker`) forbids connecting as
--     `postgres` or `worksphere_admin` via strict Zod startup validation.
-- =============================================================================

-- 1. Ensure `postgres` can access `private` schema and owns ONLY the 8 audited functions
GRANT USAGE ON SCHEMA private TO postgres;

ALTER FUNCTION private.auth_find_user_by_email(TEXT) OWNER TO postgres;
ALTER FUNCTION private.auth_find_refresh_token(TEXT) OWNER TO postgres;
ALTER FUNCTION private.auth_find_invitation_by_token(TEXT) OWNER TO postgres;
ALTER FUNCTION private.is_org_owner(UUID, UUID) OWNER TO postgres;
ALTER FUNCTION private.org_has_any_member(UUID) OWNER TO postgres;
ALTER FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole") OWNER TO postgres;
ALTER FUNCTION private.outbox_list_pending_org_ids(INT, INT) OWNER TO postgres;
ALTER FUNCTION private.tasks_list_overdue_org_ids(INT) OWNER TO postgres;

-- 2. Pin immutable search_path = pg_catalog on all 8 SECURITY DEFINER functions
ALTER FUNCTION private.auth_find_user_by_email(TEXT) SET search_path = pg_catalog;
ALTER FUNCTION private.auth_find_refresh_token(TEXT) SET search_path = pg_catalog;
ALTER FUNCTION private.auth_find_invitation_by_token(TEXT) SET search_path = pg_catalog;
ALTER FUNCTION private.is_org_owner(UUID, UUID) SET search_path = pg_catalog;
ALTER FUNCTION private.org_has_any_member(UUID) SET search_path = pg_catalog;
ALTER FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole") SET search_path = pg_catalog;
ALTER FUNCTION private.outbox_list_pending_org_ids(INT, INT) SET search_path = pg_catalog;
ALTER FUNCTION private.tasks_list_overdue_org_ids(INT) SET search_path = pg_catalog;

-- 3. Lock down auth/token lookup EXECUTE strictly to worksphere_authenticator
REVOKE ALL ON FUNCTION private.auth_find_user_by_email(TEXT)
  FROM PUBLIC, worksphere_app, worksphere_admin, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.auth_find_user_by_email(TEXT) TO worksphere_authenticator;

REVOKE ALL ON FUNCTION private.auth_find_refresh_token(TEXT)
  FROM PUBLIC, worksphere_app, worksphere_admin, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.auth_find_refresh_token(TEXT) TO worksphere_authenticator;

REVOKE ALL ON FUNCTION private.auth_find_invitation_by_token(TEXT)
  FROM PUBLIC, worksphere_app, worksphere_admin, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.auth_find_invitation_by_token(TEXT) TO worksphere_authenticator;

-- 4. Lock down boolean RLS & org-ID discovery helpers strictly to worksphere_app
REVOKE ALL ON FUNCTION private.is_org_owner(UUID, UUID)
  FROM PUBLIC, worksphere_admin, worksphere_authenticator, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.is_org_owner(UUID, UUID) TO worksphere_app;

REVOKE ALL ON FUNCTION private.org_has_any_member(UUID)
  FROM PUBLIC, worksphere_admin, worksphere_authenticator, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.org_has_any_member(UUID) TO worksphere_app;

REVOKE ALL ON FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole")
  FROM PUBLIC, worksphere_admin, worksphere_authenticator, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole") TO worksphere_app;

REVOKE ALL ON FUNCTION private.outbox_list_pending_org_ids(INT, INT)
  FROM PUBLIC, worksphere_admin, worksphere_authenticator, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.outbox_list_pending_org_ids(INT, INT) TO worksphere_app;

REVOKE ALL ON FUNCTION private.tasks_list_overdue_org_ids(INT)
  FROM PUBLIC, worksphere_admin, worksphere_authenticator, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.tasks_list_overdue_org_ids(INT) TO worksphere_app;

-- 5. Fail-fast security assertions: roles, RLS/FORCE RLS, platform_audit_logs,
--    ownership, search_path, and EXECUTE ACLs
DO $$
DECLARE
  v_priv_roles INT;
  v_definer_login BOOLEAN;
  v_definer_super BOOLEAN;
  v_definer_bypassrls BOOLEAN;
  v_unprotected_tables INT;
  v_auth_table_privs INT;
  v_auth_seq_privs INT;
  v_bad_funcs INT;
  v_public_exec_count INT;
BEGIN
  -- Assert none of the 4 WorkSphere login roles have SUPERUSER or BYPASSRLS
  SELECT COUNT(*) INTO v_priv_roles
  FROM pg_catalog.pg_roles
  WHERE rolname IN (
    'worksphere_admin',
    'worksphere_app',
    'worksphere_authenticator',
    'worksphere_platform_auditor'
  )
    AND (rolsuper = TRUE OR rolbypassrls = TRUE);

  IF v_priv_roles <> 0 THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: % WorkSphere role(s) have SUPERUSER or BYPASSRLS', v_priv_roles;
  END IF;

  -- Assert placeholder worksphere_auth_definer exists with NOLOGIN, NOSUPERUSER, NOBYPASSRLS
  SELECT rolcanlogin, rolsuper, rolbypassrls
  INTO v_definer_login, v_definer_super, v_definer_bypassrls
  FROM pg_catalog.pg_roles
  WHERE rolname = 'worksphere_auth_definer';

  IF NOT FOUND OR v_definer_login OR v_definer_super OR v_definer_bypassrls THEN
    RAISE EXCEPTION 'SECURITY ASSERTION FAILED: worksphere_auth_definer must exist with NOLOGIN, NOSUPERUSER, NOBYPASSRLS';
  END IF;

  -- Assert every WorkSphere-owned tenant table in public has RLS and FORCE RLS enabled
  -- (excluding Prisma metadata and platform_audit_logs, which uses table-level role separation)
  SELECT COUNT(*) INTO v_unprotected_tables
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND pg_catalog.pg_get_userbyid(c.relowner) = 'worksphere_admin'
    AND c.relname NOT IN ('_prisma_migrations', 'platform_audit_logs')
    AND (c.relrowsecurity IS DISTINCT FROM TRUE OR c.relforcerowsecurity IS DISTINCT FROM TRUE);

  IF v_unprotected_tables <> 0 THEN
    RAISE EXCEPTION 'RLS ASSERTION FAILED: % WorkSphere table(s) in public missing ENABLE/FORCE ROW LEVEL SECURITY', v_unprotected_tables;
  END IF;

  -- Assert effective table-level privilege separation on public.platform_audit_logs
  -- (has_table_privilege evaluates effective ACLs including inherited and PUBLIC grants)
  IF NOT pg_catalog.has_table_privilege('worksphere_app', 'public.platform_audit_logs', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_app', 'public.platform_audit_logs', 'SELECT')
     OR pg_catalog.has_table_privilege('worksphere_app', 'public.platform_audit_logs', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_app', 'public.platform_audit_logs', 'DELETE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app must have INSERT-only access on public.platform_audit_logs';
  END IF;

  IF NOT pg_catalog.has_table_privilege('worksphere_platform_auditor', 'public.platform_audit_logs', 'SELECT')
     OR pg_catalog.has_table_privilege('worksphere_platform_auditor', 'public.platform_audit_logs', 'INSERT')
     OR pg_catalog.has_table_privilege('worksphere_platform_auditor', 'public.platform_audit_logs', 'UPDATE')
     OR pg_catalog.has_table_privilege('worksphere_platform_auditor', 'public.platform_audit_logs', 'DELETE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_platform_auditor must have SELECT-only access on public.platform_audit_logs';
  END IF;

  -- Assert worksphere_app has USAGE only (no CREATE) on private schema
  IF NOT pg_catalog.has_schema_privilege('worksphere_app', 'private', 'USAGE')
     OR pg_catalog.has_schema_privilege('worksphere_app', 'private', 'CREATE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app must have USAGE only (no CREATE) on schema private';
  END IF;

  -- Assert worksphere_authenticator has ZERO effective relation or sequence privileges
  -- on WorkSphere-owned objects in public (Supabase grants PUBLIC USAGE on public,
  -- so object-level isolation is enforced and asserted directly across tables,
  -- partitioned tables, views, materialized views, foreign tables, and sequences)
  SELECT COUNT(*) INTO v_auth_table_privs
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND pg_catalog.pg_get_userbyid(c.relowner) = 'worksphere_admin'
    AND (
      pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'SELECT')
      OR pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'INSERT')
      OR pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'UPDATE')
      OR pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'DELETE')
      OR pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'TRUNCATE')
      OR pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'REFERENCES')
      OR pg_catalog.has_table_privilege('worksphere_authenticator', c.oid, 'TRIGGER')
    );

  IF v_auth_table_privs <> 0 THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_authenticator has relation privileges on % WorkSphere object(s) in public', v_auth_table_privs;
  END IF;

  SELECT COUNT(*) INTO v_auth_seq_privs
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'S'
    AND pg_catalog.pg_get_userbyid(c.relowner) = 'worksphere_admin'
    AND (
      pg_catalog.has_sequence_privilege('worksphere_authenticator', c.oid, 'USAGE')
      OR pg_catalog.has_sequence_privilege('worksphere_authenticator', c.oid, 'SELECT')
      OR pg_catalog.has_sequence_privilege('worksphere_authenticator', c.oid, 'UPDATE')
    );

  IF v_auth_seq_privs <> 0 THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_authenticator has sequence privileges on % WorkSphere sequence(s) in public', v_auth_seq_privs;
  END IF;

  -- Assert all 8 private.* functions are SECURITY DEFINER, owned by postgres,
  -- with exact proconfig = ARRAY['search_path=pg_catalog']
  SELECT COUNT(*) INTO v_bad_funcs
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private'
    AND p.proname IN (
      'auth_find_user_by_email',
      'auth_find_refresh_token',
      'auth_find_invitation_by_token',
      'is_org_owner',
      'org_has_any_member',
      'has_valid_invitation',
      'outbox_list_pending_org_ids',
      'tasks_list_overdue_org_ids'
    )
    AND (
      p.prosecdef IS DISTINCT FROM TRUE
      OR pg_catalog.pg_get_userbyid(p.proowner) IS DISTINCT FROM 'postgres'
      OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
    );

  IF v_bad_funcs <> 0 THEN
    RAISE EXCEPTION 'DEFINER ASSERTION FAILED: % private.* function(s) failed ownership/SECURITY DEFINER/search_path check', v_bad_funcs;
  END IF;

  -- Assert PUBLIC (grantee=0) has ZERO EXECUTE grants on private.* functions
  SELECT COUNT(*) INTO v_public_exec_count
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
  WHERE n.nspname = 'private'
    AND a.grantee = 0
    AND a.privilege_type = 'EXECUTE';

  IF v_public_exec_count <> 0 THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: PUBLIC (grantee=0) has EXECUTE on % private.* function(s)', v_public_exec_count;
  END IF;

  -- Assert exact EXECUTE boundaries
  IF NOT pg_catalog.has_function_privilege('worksphere_authenticator', 'private.auth_find_user_by_email(text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_authenticator', 'private.auth_find_refresh_token(text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_authenticator', 'private.auth_find_invitation_by_token(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_authenticator missing EXECUTE on private.auth_*';
  END IF;

  IF pg_catalog.has_function_privilege('worksphere_app', 'private.auth_find_user_by_email(text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_app', 'private.auth_find_refresh_token(text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('worksphere_app', 'private.auth_find_invitation_by_token(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app must NOT have EXECUTE on private.auth_*';
  END IF;

  IF NOT pg_catalog.has_function_privilege('worksphere_app', 'private.is_org_owner(uuid,uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'private.org_has_any_member(uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'private.has_valid_invitation(uuid,uuid,public."OrganizationRole")', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'private.outbox_list_pending_org_ids(integer,integer)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('worksphere_app', 'private.tasks_list_overdue_org_ids(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app missing EXECUTE on RLS/discovery helpers';
  END IF;
END
$$;
