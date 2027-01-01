-- Rules that must hold in every WorkSphere database, whatever a backup says. Matching the source is
-- not enough on its own: a source that was already wrong would be reproduced faithfully.
\set ON_ERROR_STOP 1
DO $$
DECLARE
  problems TEXT[];
BEGIN
  WITH app_tables AS (
    SELECT c.oid, c.relname, c.relowner, c.relrowsecurity AND c.relforcerowsecurity AS protected
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND c.relname <> '_prisma_migrations'
  ), found AS (
    SELECT 'worksphere_app can ' || p || ' ' || t AS problem
    FROM unnest(ARRAY['audit_logs', 'platform_audit_logs', 'task_activities']) t,
         unnest(ARRAY['UPDATE', 'DELETE', 'TRUNCATE']) p
    WHERE has_table_privilege('worksphere_app', 'public.' || t, p)
       OR (p = 'UPDATE' AND has_any_column_privilege('worksphere_app', 'public.' || t, p))
    UNION ALL
    SELECT 'worksphere_app cannot ' || split_part(need, ' ', 1) || ' ' || split_part(need, ' ', 2)
    FROM unnest(ARRAY['SELECT audit_logs', 'INSERT audit_logs', 'SELECT tasks', 'INSERT tasks',
                      'UPDATE tasks', 'SELECT memberships', 'INSERT outbox_events']) need
    WHERE NOT has_table_privilege('worksphere_app', 'public.' || split_part(need, ' ', 2), split_part(need, ' ', 1))
    UNION ALL
    SELECT 'worksphere_app can UPDATE users.is_platform_admin'
    WHERE has_column_privilege('worksphere_app', 'public.users', 'is_platform_admin', 'UPDATE')
    UNION ALL
    SELECT 'worksphere_app can SELECT invitations.token_hash'
    WHERE has_column_privilege('worksphere_app', 'public.invitations', 'token_hash', 'SELECT')
    UNION ALL
    SELECT 'row-level security is not forced on ' || relname
    FROM app_tables WHERE NOT protected AND relname <> 'platform_audit_logs'
    UNION ALL
    SELECT relname || ' is not owned by worksphere_admin'
    FROM app_tables WHERE relowner <> 'worksphere_admin'::regrole
    UNION ALL
    -- Anyone else could hide or invent migrations and mislead the release checks
    SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
           || ' has ' || a.privilege_type || ' on _prisma_migrations'
    FROM pg_class c
    LEFT JOIN pg_attribute col ON col.attrelid = c.oid AND col.attacl IS NOT NULL,
         aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner)) || COALESCE(col.attacl, '{}')) a
    WHERE c.oid = to_regclass('public._prisma_migrations') AND a.grantee <> 'worksphere_admin'::regrole
    UNION ALL
    SELECT '_prisma_migrations is not owned by worksphere_admin'
    FROM pg_class
    WHERE oid = to_regclass('public._prisma_migrations') AND relowner <> 'worksphere_admin'::regrole
    UNION ALL
    SELECT 'worksphere_authenticator can read ' || relname
    FROM app_tables WHERE has_any_column_privilege('worksphere_authenticator', oid, 'SELECT')
    UNION ALL
    SELECT 'PUBLIC has ' || a.privilege_type || ' on ' || c.relname
    FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.relnamespace = 'public'::regnamespace AND a.grantee = 0
    UNION ALL
    SELECT rolname || ' has a cluster-wide privilege it must not have'
    FROM pg_roles
    WHERE rolname IN ('worksphere_admin', 'worksphere_app', 'worksphere_authenticator', 'worksphere_platform_auditor')
      AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
    UNION ALL
    SELECT 'worksphere_authenticator cannot look up accounts to sign in'
    WHERE NOT has_function_privilege('worksphere_authenticator', 'private.auth_find_user_by_email(text)', 'EXECUTE')
    UNION ALL
    SELECT 'private.' || p.proname || ' is not owned by worksphere_auth_definer'
    FROM pg_proc p
    WHERE p.pronamespace = 'private'::regnamespace AND p.prosecdef
      AND p.proowner <> 'worksphere_auth_definer'::regrole
  )
  SELECT array_agg(problem ORDER BY problem) INTO problems FROM found;

  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'Database permissions are wrong: %', array_to_string(problems, '; ');
  END IF;
END
$$;
