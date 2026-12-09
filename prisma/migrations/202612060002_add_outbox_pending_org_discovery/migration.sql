-- =============================================================================
-- WorkSphere Forward-Only Migration 0004
-- Hardened SECURITY DEFINER Outbox Pending-Organization Discovery Function
--
-- Returns ONLY distinct organization UUIDs that have PENDING or retryable
-- FAILED rows in public.outbox_events. Returns ZERO event payloads, IDs, or
-- tenant data. Ownership is transferred to `worksphere_auth_definer` via
-- `infra/docker/postgres/02-apply-definer-ownership.sql`.
-- =============================================================================

CREATE OR REPLACE FUNCTION private.outbox_list_pending_org_ids(
  p_limit INT DEFAULT 50,
  p_max_attempts INT DEFAULT 5
)
RETURNS TABLE (organization_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT sub.organization_id
  FROM (
    SELECT oe.organization_id, MIN(oe.created_at) AS oldest_created_at
    FROM public.outbox_events oe
    WHERE oe.status = 'PENDING'::public."OutboxStatus"
       OR (
         oe.status = 'FAILED'::public."OutboxStatus"
         AND oe.attempts < LEAST(GREATEST(COALESCE(p_max_attempts, 5), 1), 20)
       )
    GROUP BY oe.organization_id
  ) sub
  ORDER BY sub.oldest_created_at ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
$$;

REVOKE ALL ON FUNCTION private.outbox_list_pending_org_ids(INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.outbox_list_pending_org_ids(INT, INT) TO worksphere_app;
