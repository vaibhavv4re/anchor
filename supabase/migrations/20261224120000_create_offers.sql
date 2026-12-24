-- Slice 1: Offers & Promotions
-- Tenant-scoped pricing timelines (BOGO / PERCENT / FLAT / FIXED_PRICE). The
-- full offer definition (schedule, scope, benefit, caps, version) lives in the
-- JSONB `data` column; the scalar columns exist for filtering and replication.
CREATE TABLE IF NOT EXISTS public.offers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code TEXT,
  name TEXT NOT NULL,
  offer_type TEXT NOT NULL DEFAULT 'PERCENT',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  priority INTEGER NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS offers_tenant_status_priority_idx
  ON public.offers (tenant_id, status, priority DESC);

CREATE UNIQUE INDEX IF NOT EXISTS offers_tenant_code_idx
  ON public.offers (tenant_id, lower(code))
  WHERE code IS NOT NULL AND code <> '' AND status <> 'ARCHIVED';

ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_select_offers
  ON public.offers;
CREATE POLICY tenant_select_offers
  ON public.offers
  FOR SELECT TO authenticated
  USING (tenant_id = public.jwt_tenant_id());

DROP POLICY IF EXISTS tenant_insert_offers
  ON public.offers;
CREATE POLICY tenant_insert_offers
  ON public.offers
  FOR INSERT TO authenticated
  WITH CHECK (tenant_id = public.jwt_tenant_id());

DROP POLICY IF EXISTS tenant_update_offers
  ON public.offers;
CREATE POLICY tenant_update_offers
  ON public.offers
  FOR UPDATE TO authenticated
  USING (tenant_id = public.jwt_tenant_id())
  WITH CHECK (tenant_id = public.jwt_tenant_id());

DROP POLICY IF EXISTS tenant_delete_offers
  ON public.offers;
CREATE POLICY tenant_delete_offers
  ON public.offers
  FOR DELETE TO authenticated
  USING (tenant_id = public.jwt_tenant_id());

REVOKE ALL ON public.offers FROM anon;
REVOKE ALL ON public.offers FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.offers TO authenticated;

-- Realtime: every device re-renders its menu overlay / admin timeline when the
-- tenant's offers change.
ALTER TABLE public.offers REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'offers'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.offers;
  END IF;
END $$;
