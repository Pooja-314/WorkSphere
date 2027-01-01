-- =============================================================================
-- Migration 0007: record who answers for each outbound webhook destination.
--
-- Webhooks did not record who chose their address, so they kept receiving
-- organization data after that person was removed. Deliveries now require this
-- person to still be allowed to manage webhooks; NULL means nobody does, and
-- nothing is sent.
--
-- Additive and safe with older application code: the columns are nullable, no
-- row is deleted, and RLS policies are untouched.
-- =============================================================================

ALTER TABLE "webhook_endpoints" ADD COLUMN "authorized_by_id" UUID;
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_authorized_by_id_fkey"
  FOREIGN KEY ("authorized_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "workflow_rules" ADD COLUMN "authorized_by_id" UUID;
ALTER TABLE "workflow_rules" ADD CONSTRAINT "workflow_rules_authorized_by_id_fkey"
  FOREIGN KEY ("authorized_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Existing rows: the audit log says who created and edited each one, but not
-- which edit changed the address. Only a single author is certain. Anything
-- else that sends data out is switched off until a manager turns it back on.
DO $$
DECLARE
  tbl TEXT;
  tables CONSTANT TEXT[] := ARRAY['audit_logs', 'memberships', 'users', 'webhook_endpoints', 'workflow_rules'];
  v_paused INT;
BEGIN
  -- The table owner is subject to FORCE RLS and would silently see no rows.
  -- These locks are exclusive and this block is atomic, so no other session can
  -- ever read a table while it is unforced.
  FOREACH tbl IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;

  WITH authors AS (
    SELECT organization_id, resource_id, MIN(actor_id::text)::uuid AS actor_id
    FROM public.audit_logs
    WHERE action IN ('WEBHOOK_ENDPOINT_CREATED', 'WEBHOOK_ENDPOINT_UPDATED',
                     'WORKFLOW_RULE_CREATED', 'WORKFLOW_RULE_UPDATED')
    GROUP BY organization_id, resource_id
    HAVING COUNT(DISTINCT actor_id) = 1
       AND COUNT(*) = COUNT(actor_id)
       AND bool_or(action IN ('WEBHOOK_ENDPOINT_CREATED', 'WORKFLOW_RULE_CREATED'))
  ), endpoints AS (
    UPDATE public.webhook_endpoints e SET authorized_by_id = a.actor_id
    FROM authors a
    WHERE a.organization_id = e.organization_id AND a.resource_id = e.id::text
  )
  UPDATE public.workflow_rules r SET authorized_by_id = a.actor_id
  FROM authors a
  WHERE a.organization_id = r.organization_id AND a.resource_id = r.id::text;

  WITH managers AS (
    SELECT m.organization_id, m.user_id
    FROM public.memberships m JOIN public.users u ON u.id = m.user_id AND u.is_active
    WHERE m.role IN ('OWNER', 'PROJECT_MANAGER')
  ), paused_endpoints AS (
    UPDATE public.webhook_endpoints e SET is_active = false, updated_at = now()
    WHERE e.is_active AND NOT EXISTS (
      SELECT 1 FROM managers m
      WHERE m.organization_id = e.organization_id AND m.user_id = e.authorized_by_id)
    RETURNING e.organization_id, e.id, 'webhook_endpoint' AS kind
  ), paused_rules AS (
    UPDATE public.workflow_rules r SET is_active = false, updated_at = now()
    WHERE r.is_active AND r.action_type = 'DISPATCH_WEBHOOK' AND NOT EXISTS (
      SELECT 1 FROM managers m
      WHERE m.organization_id = r.organization_id AND m.user_id = r.authorized_by_id)
    RETURNING r.organization_id, r.id, 'workflow_rule' AS kind
  )
  INSERT INTO public.audit_logs
    (organization_id, action, resource_type, resource_id, metadata, correlation_id)
  SELECT organization_id, 'WEBHOOK_PAUSED_NO_AUTHORIZER', kind, id::text,
         '{"reason":"No current manager is recorded as responsible for this address"}'::jsonb,
         'migration-0007'
  FROM (SELECT * FROM paused_endpoints UNION ALL SELECT * FROM paused_rules) paused;
  GET DIAGNOSTICS v_paused = ROW_COUNT;

  FOREACH tbl IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;

  RAISE NOTICE 'Paused % webhook endpoint(s) and rule(s) with no responsible manager', v_paused;
END
$$;
