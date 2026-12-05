-- =============================================================================
-- Migration 0002: Private Schema, FORCE RLS, Least-Privilege Users/Memberships,
--                 Append-Only Overrides, Column-Level Event Updates,
--                 State-Transition Triggers, and Hardened Auth Functions
--
-- Executed by: worksphere_admin (DATABASE_MIGRATION_URL — NOSUPERUSER, NOBYPASSRLS)
-- Post-deploy: worksphere_bootstrap runs `infra/docker/postgres/02-apply-definer-ownership.sql`
--              to transfer ownership of the `private.*` SECURITY DEFINER helpers to
--              `worksphere_auth_definer` and grant narrow table SELECT privileges.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Dedicated `private` Schema (Owned by worksphere_admin; NOT writable by app)
--    NOTE: worksphere_app receives USAGE on `private` ONLY to invoke the 3
--    boolean RLS policy helpers (`is_org_owner`, `org_has_any_member`,
--    `has_valid_invitation`). worksphere_app has ZERO EXECUTE on `private.auth_*`.
-- -----------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS private AUTHORIZATION worksphere_admin;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO worksphere_authenticator, worksphere_auth_definer, worksphere_app;

-- -----------------------------------------------------------------------------
-- 2. Boolean RLS Helper Functions (Avoid Self-Referencing RLS Recursion)
--    Hardened against cross-tenant argument probing: every helper binds its
--    arguments to transaction-local `app.current_org_id` / `app.current_user_id`
--    and returns strict boolean FALSE (via COALESCE) when context is missing
--    or mismatched. Owned by worksphere_auth_definer via 02-apply-definer-ownership.sql.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_org_owner(p_org_id UUID, p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(
    p_org_id IS NOT NULL
    AND p_user_id IS NOT NULL
    AND p_org_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND p_user_id = NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.organization_id = p_org_id
        AND m.user_id = p_user_id
        AND m.role = 'OWNER'::public."OrganizationRole"
    ),
    false
  );
$$;
REVOKE ALL ON FUNCTION private.is_org_owner(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_org_owner(UUID, UUID) TO worksphere_app;

CREATE OR REPLACE FUNCTION private.org_has_any_member(p_org_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(
    p_org_id IS NOT NULL
    AND p_org_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.organization_id = p_org_id
    ),
    false
  );
$$;
REVOKE ALL ON FUNCTION private.org_has_any_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.org_has_any_member(UUID) TO worksphere_app;

CREATE OR REPLACE FUNCTION private.has_valid_invitation(
  p_org_id UUID,
  p_user_id UUID,
  p_role public."OrganizationRole"
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(
    p_org_id IS NOT NULL
    AND p_user_id IS NOT NULL
    AND p_role IS NOT NULL
    AND NULLIF(pg_catalog.current_setting('app.invitation_token_hash', true), '') IS NOT NULL
    AND p_org_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND p_user_id = NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM public.invitations inv
      JOIN public.users u ON pg_catalog.lower(u.email) = pg_catalog.lower(inv.email)
      WHERE inv.organization_id = p_org_id
        AND u.id = p_user_id
        AND inv.role = p_role
        AND inv.token_hash = NULLIF(pg_catalog.current_setting('app.invitation_token_hash', true), '')
        AND inv.accepted_at IS NULL
        AND inv.expires_at > pg_catalog.now()
    ),
    false
  );
$$;
REVOKE ALL ON FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole") FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.has_valid_invitation(UUID, UUID, public."OrganizationRole") TO worksphere_app;

-- -----------------------------------------------------------------------------
-- 3. Enable & Force RLS on All 15 Standard Tenant-Scoped Business/Audit Tables
--    (public.invitations has dedicated owner/invitee policies in Section 4e)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'teams',
    'team_members',
    'projects',
    'milestones',
    'tasks',
    'comments',
    'attachments',
    'task_activities',
    'workflow_rules',
    'workflow_executions',
    'notifications',
    'notification_deliveries',
    'outbox_events',
    'webhook_events',
    'audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT USING (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::uuid)',
      tbl || '_select_tenant', tbl
    );

    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::uuid)',
      tbl || '_insert_tenant', tbl
    );

    IF tbl NOT IN ('audit_logs', 'task_activities') THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR UPDATE USING (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::uuid) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::uuid)',
        tbl || '_update_tenant', tbl
      );
    END IF;

    IF tbl NOT IN ('audit_logs', 'task_activities', 'workflow_executions', 'notification_deliveries', 'outbox_events', 'webhook_events') THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR DELETE USING (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::uuid)',
        tbl || '_delete_tenant', tbl
      );
    END IF;
  END LOOP;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. Enable & Force RLS on All 4 Identity / Organization Bridge Tables
-- -----------------------------------------------------------------------------

-- 4a. public.users (Self-registration cannot set is_platform_admin = true;
--     UPDATE restricted at column level to full_name, updated_at ONLY)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;

CREATE POLICY users_select_scoped ON public.users
  FOR SELECT
  USING (
    id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.user_id = public.users.id
        AND m.organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    )
  );

CREATE POLICY users_insert_self ON public.users
  FOR INSERT
  WITH CHECK (
    id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    AND is_platform_admin = false
  );

CREATE POLICY users_update_self ON public.users
  FOR UPDATE
  USING (id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (
    id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    AND is_platform_admin = false
  );

-- 4b. public.refresh_tokens
ALTER TABLE public.refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refresh_tokens FORCE ROW LEVEL SECURITY;

CREATE POLICY refresh_tokens_select_owner ON public.refresh_tokens
  FOR SELECT
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

CREATE POLICY refresh_tokens_insert_owner ON public.refresh_tokens
  FOR INSERT
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

CREATE POLICY refresh_tokens_update_owner ON public.refresh_tokens
  FOR UPDATE
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

CREATE POLICY refresh_tokens_delete_owner ON public.refresh_tokens
  FOR DELETE
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

-- 4c. public.organizations
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY;

CREATE POLICY organizations_select_member ON public.organizations
  FOR SELECT
  USING (
    id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    OR EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.organization_id = public.organizations.id
        AND m.user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    )
  );

CREATE POLICY organizations_insert_scoped ON public.organizations
  FOR INSERT
  WITH CHECK (id = NULLIF(current_setting('app.current_org_id', true), '')::uuid);

CREATE POLICY organizations_update_scoped ON public.organizations
  FOR UPDATE
  USING (
    id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    AND private.is_org_owner(id, NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  )
  WITH CHECK (
    id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    AND private.is_org_owner(id, NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  );

-- 4d. public.memberships (Explicit Role & Invitation Authorization — NOT org_id alone)
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY memberships_select_scoped ON public.memberships
  FOR SELECT
  USING (
    user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
  );

-- INSERT allowed ONLY when:
--   (a) Bootstrap creator of an empty brand-new org becomes its first OWNER, OR
--   (b) Acting user is already an OWNER of organization_id, OR
--   (c) Acting user is accepting a valid, unexpired invitation matching their email & exact role
CREATE POLICY memberships_insert_authorized ON public.memberships
  FOR INSERT
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    AND (
      (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
        AND role = 'OWNER'::public."OrganizationRole"
        AND NOT private.org_has_any_member(organization_id)
      )
      OR private.is_org_owner(
        organization_id,
        NULLIF(current_setting('app.current_user_id', true), '')::uuid
      )
      OR (
        user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
        AND private.has_valid_invitation(
          organization_id,
          NULLIF(current_setting('app.current_user_id', true), '')::uuid,
          role
        )
      )
    )
  );

-- UPDATE allowed ONLY when acting user is an OWNER of organization_id
CREATE POLICY memberships_update_owner_only ON public.memberships
  FOR UPDATE
  USING (
    organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    AND private.is_org_owner(
      organization_id,
      NULLIF(current_setting('app.current_user_id', true), '')::uuid
    )
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    AND private.is_org_owner(
      organization_id,
      NULLIF(current_setting('app.current_user_id', true), '')::uuid
    )
  );

-- DELETE allowed ONLY when acting user is an OWNER of organization_id OR leaving their own membership
CREATE POLICY memberships_delete_authorized ON public.memberships
  FOR DELETE
  USING (
    organization_id = NULLIF(current_setting('app.current_org_id', true), '')::uuid
    AND (
      user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      OR private.is_org_owner(
        organization_id,
        NULLIF(current_setting('app.current_user_id', true), '')::uuid
      )
    )
  );

-- 4e. public.invitations (Dedicated Owner & Token-Bound Invitee Policies)
ALTER TABLE public.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invitations FORCE ROW LEVEL SECURITY;

-- SELECT: Org OWNER can view org invitations; non-owner invitee can SELECT (and FOR UPDATE lock)
-- ONLY their own exact token-matched, unexpired, unaccepted invitation.
CREATE POLICY invitations_select_scoped ON public.invitations
  FOR SELECT
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND (
      private.is_org_owner(
        organization_id,
        NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
      )
      OR (
        token_hash = NULLIF(pg_catalog.current_setting('app.invitation_token_hash', true), '')
        AND accepted_at IS NULL
        AND expires_at > pg_catalog.now()
        AND EXISTS (
          SELECT 1
          FROM public.users u
          WHERE u.id = NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
            AND pg_catalog.lower(u.email) = pg_catalog.lower(public.invitations.email)
        )
      )
    )
  );

-- INSERT: Strictly Org OWNER only
CREATE POLICY invitations_insert_owner_only ON public.invitations
  FOR INSERT
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND private.is_org_owner(
      organization_id,
      NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
    )
  );

-- UPDATE: Strictly the token-holding invitee marking their own unexpired invitation as accepted
-- (Combined with column-level GRANT UPDATE (accepted_at) ON public.invitations TO worksphere_app)
CREATE POLICY invitations_update_invitee_only ON public.invitations
  FOR UPDATE
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND token_hash = NULLIF(pg_catalog.current_setting('app.invitation_token_hash', true), '')
    AND accepted_at IS NULL
    AND expires_at > pg_catalog.now()
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
        AND pg_catalog.lower(u.email) = pg_catalog.lower(public.invitations.email)
    )
  )
  WITH CHECK (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND token_hash = NULLIF(pg_catalog.current_setting('app.invitation_token_hash', true), '')
    AND accepted_at IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
        AND pg_catalog.lower(u.email) = pg_catalog.lower(public.invitations.email)
    )
  );

-- DELETE: Strictly Org OWNER only (revoking pending invitations)
CREATE POLICY invitations_delete_owner_only ON public.invitations
  FOR DELETE
  USING (
    organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid
    AND private.is_org_owner(
      organization_id,
      NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
    )
  );

-- -----------------------------------------------------------------------------
-- 5. Explicit Privilege Overrides (Overriding Phase 1A Default Table Grants)
-- -----------------------------------------------------------------------------

-- public.users: revoke table-level UPDATE/DELETE; grant column-level UPDATE ONLY on safe profile fields
-- (Blocks worksphere_app from modifying is_platform_admin, is_active, password_hash, email, id)
REVOKE UPDATE, DELETE ON public.users FROM worksphere_app;
GRANT UPDATE (full_name, updated_at) ON public.users TO worksphere_app;

-- public.organizations: no DELETE by runtime app role
REVOKE DELETE ON public.organizations FROM worksphere_app;

-- public.memberships: column-level UPDATE strictly on role & updated_at (cannot rewrite user_id/organization_id)
REVOKE UPDATE ON public.memberships FROM worksphere_app;
GRANT UPDATE (role, updated_at) ON public.memberships TO worksphere_app;

-- public.invitations: hide token_hash from SELECT and restrict UPDATE strictly to accepted_at
REVOKE SELECT, UPDATE ON public.invitations FROM worksphere_app;
GRANT SELECT (id, organization_id, email, role, invited_by_id, expires_at, accepted_at, created_at)
  ON public.invitations TO worksphere_app;
GRANT UPDATE (accepted_at) ON public.invitations TO worksphere_app;

-- Strict append-only tenant tables: SELECT + INSERT only for worksphere_app
REVOKE UPDATE, DELETE ON public.audit_logs, public.task_activities FROM worksphere_app;

-- Platform audit logs (no tenant RLS; table-level role separation):
-- INSERT-only for worksphere_app; SELECT-only for worksphere_platform_auditor
REVOKE ALL ON public.platform_audit_logs FROM PUBLIC, worksphere_app, worksphere_platform_auditor;
GRANT INSERT ON public.platform_audit_logs TO worksphere_app;
GRANT SELECT ON public.platform_audit_logs TO worksphere_platform_auditor;

-- Event & execution tables: revoke table-level UPDATE/DELETE, grant column-level UPDATE only
REVOKE UPDATE, DELETE ON public.workflow_executions FROM worksphere_app;
GRANT UPDATE (status, error_message, started_at, completed_at)
  ON public.workflow_executions TO worksphere_app;

REVOKE UPDATE, DELETE ON public.notification_deliveries FROM worksphere_app;
GRANT UPDATE (status, attempts, last_error, sent_at, updated_at)
  ON public.notification_deliveries TO worksphere_app;

REVOKE UPDATE, DELETE ON public.outbox_events FROM worksphere_app;
GRANT UPDATE (status, attempts, last_error, published_at)
  ON public.outbox_events TO worksphere_app;

REVOKE UPDATE, DELETE ON public.webhook_events FROM worksphere_app;
GRANT UPDATE (status, processed_at, error_message)
  ON public.webhook_events TO worksphere_app;

-- -----------------------------------------------------------------------------
-- 6. Defense-in-Depth Append-Only Triggers (Ordinary DML Protection Only)
--    NOTE: Prevents accidental/ordinary UPDATE & DELETE. Does NOT protect
--    against deliberate privileged table-owner/superuser ALTER/DROP TRIGGER.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.prevent_append_only_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Append-only table %: % is prohibited', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION private.prevent_append_only_mutation() FROM PUBLIC;

CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

CREATE TRIGGER trg_task_activities_append_only
  BEFORE UPDATE OR DELETE ON public.task_activities
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

CREATE TRIGGER trg_platform_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON public.platform_audit_logs
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

-- -----------------------------------------------------------------------------
-- 7. Event & Execution State-Transition Triggers
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.enforce_workflow_execution_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'PENDING' AND NEW.status IN ('RUNNING', 'FAILED'))
     OR (OLD.status = 'RUNNING' AND NEW.status IN ('SUCCEEDED', 'FAILED')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid workflow_executions transition: % -> %', OLD.status, NEW.status
    USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION private.enforce_workflow_execution_transition() FROM PUBLIC;

CREATE TRIGGER trg_workflow_executions_transition
  BEFORE UPDATE ON public.workflow_executions
  FOR EACH ROW EXECUTE FUNCTION private.enforce_workflow_execution_transition();

CREATE OR REPLACE FUNCTION private.enforce_notification_delivery_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'PENDING' AND NEW.status IN ('SENT', 'FAILED', 'DEAD_LETTER'))
     OR (OLD.status = 'FAILED' AND NEW.status IN ('PENDING', 'SENT', 'DEAD_LETTER'))
     OR (OLD.status = 'DEAD_LETTER' AND NEW.status = 'PENDING') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid notification_deliveries transition: % -> %', OLD.status, NEW.status
    USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION private.enforce_notification_delivery_transition() FROM PUBLIC;

CREATE TRIGGER trg_notification_deliveries_transition
  BEFORE UPDATE ON public.notification_deliveries
  FOR EACH ROW EXECUTE FUNCTION private.enforce_notification_delivery_transition();

CREATE OR REPLACE FUNCTION private.enforce_outbox_event_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'PENDING' AND NEW.status IN ('PUBLISHED', 'FAILED'))
     OR (OLD.status = 'FAILED' AND NEW.status IN ('PENDING', 'PUBLISHED')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid outbox_events transition: % -> %', OLD.status, NEW.status
    USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION private.enforce_outbox_event_transition() FROM PUBLIC;

CREATE TRIGGER trg_outbox_events_transition
  BEFORE UPDATE ON public.outbox_events
  FOR EACH ROW EXECUTE FUNCTION private.enforce_outbox_event_transition();

CREATE OR REPLACE FUNCTION private.enforce_webhook_event_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status = 'RECEIVED' AND NEW.status IN ('PROCESSED', 'FAILED'))
     OR (OLD.status = 'FAILED' AND NEW.status = 'PROCESSED') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid webhook_events transition: % -> %', OLD.status, NEW.status
    USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION private.enforce_webhook_event_transition() FROM PUBLIC;

CREATE TRIGGER trg_webhook_events_transition
  BEFORE UPDATE ON public.webhook_events
  FOR EACH ROW EXECUTE FUNCTION private.enforce_webhook_event_transition();

-- -----------------------------------------------------------------------------
-- 8. Hardened SECURITY DEFINER Authentication Lookup Functions (Minimum Fields)
--    Ownership transferred to `worksphere_auth_definer` by post-deploy script
--    `infra/docker/postgres/02-apply-definer-ownership.sql`.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.auth_find_user_by_email(p_email TEXT)
RETURNS TABLE (
  id UUID,
  email TEXT,
  password_hash TEXT,
  is_platform_admin BOOLEAN,
  is_active BOOLEAN
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT u.id, u.email, u.password_hash, u.is_platform_admin, u.is_active
  FROM public.users u
  WHERE lower(u.email) = lower(p_email)
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION private.auth_find_user_by_email(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.auth_find_user_by_email(TEXT) TO worksphere_authenticator;

CREATE OR REPLACE FUNCTION private.auth_find_refresh_token(p_token_hash TEXT)
RETURNS TABLE (
  id UUID,
  user_id UUID,
  token_family_id UUID,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  replaced_by_id UUID
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT rt.id, rt.user_id, rt.token_family_id, rt.expires_at, rt.revoked_at, rt.replaced_by_id
  FROM public.refresh_tokens rt
  WHERE rt.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION private.auth_find_refresh_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.auth_find_refresh_token(TEXT) TO worksphere_authenticator;

CREATE OR REPLACE FUNCTION private.auth_find_invitation_by_token(p_token_hash TEXT)
RETURNS TABLE (
  id UUID,
  organization_id UUID,
  role public."OrganizationRole",
  expires_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT inv.id, inv.organization_id, inv.role, inv.expires_at, inv.accepted_at
  FROM public.invitations inv
  WHERE inv.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION private.auth_find_invitation_by_token(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.auth_find_invitation_by_token(TEXT) TO worksphere_authenticator;
