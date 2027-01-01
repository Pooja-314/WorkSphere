-- =============================================================================
-- WorkSphere Forward-Only Migration 0005
-- Outbound Webhook Endpoints, Immutable Delivery History, FORCE RLS,
-- State-Transition Enforcement & Hardened Overdue-Task Org Discovery
-- =============================================================================

-- 1. Enum for outbound webhook delivery lifecycle
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('PENDING', 'DELIVERED', 'FAILED', 'DEAD_LETTER');

-- 2. Organization-scoped outbound webhook endpoints (soft-delete only; history preserved)
CREATE TABLE "webhook_endpoints" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "subscribed_events" TEXT[] NOT NULL,
    "secret_ciphertext" TEXT NOT NULL,
    "secret_key_version" INTEGER NOT NULL DEFAULT 1,
    "secret_prefix" TEXT NOT NULL,
    "secret_rotated_at" TIMESTAMPTZ(6),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhook_endpoints_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "webhook_endpoints_secret_key_version_check" CHECK ("secret_key_version" >= 1)
);

CREATE UNIQUE INDEX "webhook_endpoints_organization_id_id_key"
  ON "webhook_endpoints"("organization_id", "id");

CREATE INDEX "webhook_endpoints_organization_id_is_active_deleted_at_idx"
  ON "webhook_endpoints"("organization_id", "is_active", "deleted_at");

ALTER TABLE "webhook_endpoints"
  ADD CONSTRAINT "webhook_endpoints_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. Outbound webhook delivery log (ON DELETE NO ACTION preserves history; immutable identity/payload)
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "webhook_endpoint_id" UUID NOT NULL,
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "replay_count" INTEGER NOT NULL DEFAULT 0,
    "http_status" INTEGER,
    "last_error" TEXT,
    "delivered_at" TIMESTAMPTZ(6),
    "last_replayed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "webhook_deliveries_organization_id_idempotency_key_key"
  ON "webhook_deliveries"("organization_id", "idempotency_key");

CREATE UNIQUE INDEX "webhook_deliveries_org_endpoint_event_key"
  ON "webhook_deliveries"("organization_id", "webhook_endpoint_id", "event_id");

CREATE INDEX "webhook_deliveries_organization_id_status_created_at_idx"
  ON "webhook_deliveries"("organization_id", "status", "created_at" DESC);

CREATE INDEX "webhook_deliveries_org_endpoint_created_at_idx"
  ON "webhook_deliveries"("organization_id", "webhook_endpoint_id", "created_at" DESC);

ALTER TABLE "webhook_deliveries"
  ADD CONSTRAINT "webhook_deliveries_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhook_deliveries"
  ADD CONSTRAINT "webhook_deliveries_org_endpoint_fkey"
  FOREIGN KEY ("organization_id", "webhook_endpoint_id")
  REFERENCES "webhook_endpoints"("organization_id", "id")
  ON DELETE NO ACTION ON UPDATE CASCADE;

-- 4. FORCE ROW LEVEL SECURITY on both new tables (explicit USING + WITH CHECK)
ALTER TABLE public.webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_endpoints FORCE ROW LEVEL SECURITY;

CREATE POLICY webhook_endpoints_select_tenant ON public.webhook_endpoints
  FOR SELECT
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid);

CREATE POLICY webhook_endpoints_insert_tenant ON public.webhook_endpoints
  FOR INSERT
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid);

CREATE POLICY webhook_endpoints_update_tenant ON public.webhook_endpoints
  FOR UPDATE
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid);

ALTER TABLE public.webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_deliveries FORCE ROW LEVEL SECURITY;

CREATE POLICY webhook_deliveries_select_tenant ON public.webhook_deliveries
  FOR SELECT
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid);

CREATE POLICY webhook_deliveries_insert_tenant ON public.webhook_deliveries
  FOR INSERT
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid);

CREATE POLICY webhook_deliveries_update_tenant ON public.webhook_deliveries
  FOR UPDATE
  USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_org_id', true), '')::uuid);

-- 5. Least-privilege runtime grants for worksphere_app
--    - No DELETE on webhook_endpoints (soft-delete only via deleted_at + is_active=false)
--    - No DELETE on webhook_deliveries (delivery history preserved)
--    - Column-level UPDATE only on webhook_deliveries (identity & payload are immutable)
REVOKE DELETE ON public.webhook_endpoints FROM worksphere_app;

REVOKE UPDATE, DELETE ON public.webhook_deliveries FROM worksphere_app;
GRANT UPDATE (status, attempts, replay_count, http_status, last_error, delivered_at, last_replayed_at, updated_at)
  ON public.webhook_deliveries TO worksphere_app;

-- 6. State-transition, monotonic-counter & replay-separation trigger on public.webhook_deliveries
--    - DELIVERED rows are strictly terminal and completely immutable.
--    - FAILED & DEAD_LETTER -> PENDING (manual replay) requires replay_count = OLD + 1,
--      unchanged automatic retry `attempts`, and non-null `last_replayed_at`.
--    - replay_count may ONLY increment on valid manual replay transitions.
--    - Automatic retry transitions (PENDING -> DELIVERED|FAILED|DEAD_LETTER,
--      FAILED -> FAILED|DELIVERED|DEAD_LETTER) never alter replay_count.
CREATE OR REPLACE FUNCTION private.enforce_webhook_delivery_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = 'DELIVERED' THEN
    RAISE EXCEPTION 'Cannot mutate terminal DELIVERED webhook_delivery'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'webhook_deliveries attempts cannot decrease: % -> %', OLD.attempts, NEW.attempts
      USING ERRCODE = '23514';
  END IF;

  IF NEW.replay_count < OLD.replay_count THEN
    RAISE EXCEPTION 'webhook_deliveries replay_count cannot decrease: % -> %', OLD.replay_count, NEW.replay_count
      USING ERRCODE = '23514';
  END IF;

  -- Bi-directional manual replay invariant:
  -- FAILED|DEAD_LETTER -> PENDING iff replay_count = OLD + 1, attempts unchanged, last_replayed_at set.
  IF (OLD.status IN ('FAILED', 'DEAD_LETTER') AND NEW.status = 'PENDING')
     OR NEW.replay_count > OLD.replay_count THEN
    IF NOT (OLD.status IN ('FAILED', 'DEAD_LETTER') AND NEW.status = 'PENDING')
       OR NEW.replay_count <> OLD.replay_count + 1
       OR NEW.attempts <> OLD.attempts
       OR NEW.last_replayed_at IS NULL THEN
      RAISE EXCEPTION 'Invalid webhook_deliveries manual replay mutation'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  IF (OLD.status = 'PENDING' AND NEW.status IN ('DELIVERED', 'FAILED', 'DEAD_LETTER'))
     OR (OLD.status = 'FAILED' AND NEW.status IN ('DELIVERED', 'DEAD_LETTER')) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid webhook_deliveries transition: % -> %', OLD.status, NEW.status
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_webhook_delivery_transition() FROM PUBLIC;

CREATE TRIGGER trg_webhook_deliveries_transition
  BEFORE UPDATE ON public.webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION private.enforce_webhook_delivery_transition();

-- 7. Hardened SECURITY DEFINER Overdue-Task Pending-Organization Discovery Function
--    Returns ONLY distinct organization UUIDs with overdue non-DONE tasks.
--    Ownership transferred to `worksphere_auth_definer` via `02-apply-definer-ownership.sql`.
CREATE OR REPLACE FUNCTION private.tasks_list_overdue_org_ids(
  p_limit INT DEFAULT 50
)
RETURNS TABLE (organization_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT sub.organization_id
  FROM (
    SELECT t.organization_id, MIN(t.due_date) AS oldest_due_date
    FROM public.tasks t
    WHERE t.due_date IS NOT NULL
      AND t.due_date < pg_catalog.now()
      AND t.status <> 'DONE'::public."TaskStatus"
    GROUP BY t.organization_id
  ) sub
  ORDER BY sub.oldest_due_date ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
$$;

REVOKE ALL ON FUNCTION private.tasks_list_overdue_org_ids(INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.tasks_list_overdue_org_ids(INT) TO worksphere_app;
