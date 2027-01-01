-- =============================================================================
-- WorkSphere Post-Migration Auth Definer Ownership & Verification Script
--
-- Executed ONCE by `worksphere_bootstrap` AFTER `prisma migrate deploy` runs
-- Migrations 0001 and 0002.
-- =============================================================================

-- 1. Narrow SELECT-only privileges for worksphere_auth_definer (NO CREATE on public)
GRANT USAGE ON SCHEMA public TO worksphere_auth_definer;
REVOKE CREATE ON SCHEMA public FROM worksphere_auth_definer;
GRANT SELECT ON TABLE public.users, public.refresh_tokens, public.memberships, public.invitations
  TO worksphere_auth_definer;
-- Column-level SELECT only on public.outbox_events (ZERO access to payload, correlation_id, idempotency_key)
GRANT SELECT (organization_id, status, attempts, created_at) ON TABLE public.outbox_events
  TO worksphere_auth_definer;
-- Column-level SELECT only on public.tasks (ZERO access to title, description, assignee_id, etc.)
GRANT SELECT (organization_id, status, due_date) ON TABLE public.tasks
  TO worksphere_auth_definer;

-- 2. Transfer ownership of ONLY the 8 audited read-only private.* functions
--    (3 auth/token lookups for worksphere_authenticator + 3 boolean RLS helpers + 2 org-ID discovery helpers for worksphere_app)
ALTER FUNCTION private.auth_find_user_by_email(TEXT) OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.auth_find_refresh_token(TEXT) OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.auth_find_invitation_by_token(TEXT) OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.is_org_owner(UUID, UUID) OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.org_has_any_member(UUID) OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole") OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.outbox_list_pending_org_ids(INT, INT) OWNER TO worksphere_auth_definer;
ALTER FUNCTION private.tasks_list_overdue_org_ids(INT) OWNER TO worksphere_auth_definer;

-- 3. Lock down auth/token lookup EXECUTE strictly to worksphere_authenticator (ZERO for worksphere_app / PUBLIC)
REVOKE ALL ON FUNCTION private.auth_find_user_by_email(TEXT)
  FROM PUBLIC, worksphere_app, worksphere_admin, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.auth_find_user_by_email(TEXT) TO worksphere_authenticator;

REVOKE ALL ON FUNCTION private.auth_find_refresh_token(TEXT)
  FROM PUBLIC, worksphere_app, worksphere_admin, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.auth_find_refresh_token(TEXT) TO worksphere_authenticator;

REVOKE ALL ON FUNCTION private.auth_find_invitation_by_token(TEXT)
  FROM PUBLIC, worksphere_app, worksphere_admin, worksphere_platform_auditor;
GRANT EXECUTE ON FUNCTION private.auth_find_invitation_by_token(TEXT) TO worksphere_authenticator;

-- 4. Lock down boolean RLS helpers strictly to worksphere_app (ZERO for PUBLIC / others)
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

-- 5. Fail-fast verification of schema owner, function owners, PUBLIC ACLs, and EXECUTE privileges
DO $$
DECLARE
  v_private_owner TEXT;
  v_bad_owners INT;
  v_public_exec_count INT;
BEGIN
  SELECT pg_get_userbyid(nspowner) INTO v_private_owner
  FROM pg_namespace WHERE nspname = 'private';

  IF v_private_owner IS DISTINCT FROM 'worksphere_admin' THEN
    RAISE EXCEPTION 'OWNERSHIP ASSERTION FAILED: schema private owner is %, expected worksphere_admin', v_private_owner;
  END IF;

  IF NOT has_schema_privilege('worksphere_app', 'private', 'USAGE')
     OR has_schema_privilege('worksphere_app', 'private', 'CREATE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app must have USAGE only (no CREATE) on schema private';
  END IF;

  SELECT COUNT(*) INTO v_bad_owners
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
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
    AND pg_get_userbyid(p.proowner) IS DISTINCT FROM 'worksphere_auth_definer';

  IF v_bad_owners <> 0 THEN
    RAISE EXCEPTION 'OWNERSHIP ASSERTION FAILED: % private.* definer function(s) not owned by worksphere_auth_definer', v_bad_owners;
  END IF;

  SELECT COUNT(*) INTO v_public_exec_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
  WHERE n.nspname = 'private'
    AND a.grantee = 0
    AND a.privilege_type = 'EXECUTE';

  IF v_public_exec_count <> 0 THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: PUBLIC (grantee=0) has EXECUTE on % private.* function(s)', v_public_exec_count;
  END IF;

  IF has_schema_privilege('worksphere_auth_definer', 'public', 'CREATE')
     OR has_schema_privilege('worksphere_auth_definer', 'private', 'CREATE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_auth_definer must not have CREATE privilege';
  END IF;

  IF NOT has_function_privilege('worksphere_authenticator', 'private.auth_find_user_by_email(text)', 'EXECUTE')
     OR NOT has_function_privilege('worksphere_authenticator', 'private.auth_find_refresh_token(text)', 'EXECUTE')
     OR NOT has_function_privilege('worksphere_authenticator', 'private.auth_find_invitation_by_token(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_authenticator missing EXECUTE on private.auth_*';
  END IF;

  IF has_function_privilege('worksphere_app', 'private.auth_find_user_by_email(text)', 'EXECUTE')
     OR has_function_privilege('worksphere_app', 'private.auth_find_refresh_token(text)', 'EXECUTE')
     OR has_function_privilege('worksphere_app', 'private.auth_find_invitation_by_token(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app must NOT have EXECUTE on private.auth_*';
  END IF;

  IF NOT has_function_privilege('worksphere_app', 'private.is_org_owner(uuid,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('worksphere_app', 'private.org_has_any_member(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('worksphere_app', 'private.has_valid_invitation(uuid,uuid,public."OrganizationRole")', 'EXECUTE')
     OR NOT has_function_privilege('worksphere_app', 'private.outbox_list_pending_org_ids(integer,integer)', 'EXECUTE')
     OR NOT has_function_privilege('worksphere_app', 'private.tasks_list_overdue_org_ids(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PRIVILEGE ASSERTION FAILED: worksphere_app missing EXECUTE on RLS/discovery helpers';
  END IF;
END
$$;
