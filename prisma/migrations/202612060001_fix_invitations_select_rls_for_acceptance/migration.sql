-- =============================================================================
-- WorkSphere Forward-Only Migration 0003
-- Fix `invitations_select_scoped` RLS policy for non-owner invitation acceptance
--
-- Root Cause:
--   In PostgreSQL RLS, an UPDATE statement referencing table columns (e.g.
--   `WHERE id = $1 AND accepted_at IS NULL`) evaluates FOR SELECT policies as
--   an implicit WITH CHECK on the updated row. Previously,
--   `invitations_select_scoped` required `accepted_at IS NULL` for non-owner
--   invitees while `invitations_update_invitee_only` WITH CHECK required
--   `accepted_at IS NOT NULL`, causing every invitee acceptance UPDATE to fail
--   with SQLSTATE 42501.
--
-- Security Note:
--   Removing `accepted_at IS NULL` from the non-owner invitee SELECT branch
--   allows the token-holding invitee to SELECT their own accepted invitation
--   until `expires_at` when presenting the matching `app.invitation_token_hash`,
--   `app.current_org_id`, and `app.current_user_id`.
--   - Re-acceptance remains blocked by `invitations_update_invitee_only`
--     (`USING` requires `accepted_at IS NULL` AND `expires_at > now()`).
--   - Duplicate membership creation remains blocked by
--     `private.has_valid_invitation(...)` (`accepted_at IS NULL` AND
--     `expires_at > now()`).
--   - `token_hash` remains hidden from `worksphere_app` via column-level SELECT.
--   - Cross-organization invitations remain invisible because
--     `organization_id = app.current_org_id` is strictly enforced.
-- =============================================================================

DROP POLICY invitations_select_scoped ON public.invitations;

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
