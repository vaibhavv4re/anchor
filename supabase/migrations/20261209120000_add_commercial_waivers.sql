-- Append-only commercial balance waivers. These are settlement records,
-- not tax adjustments or credit notes. Issued invoices remain unchanged.
CREATE TABLE IF NOT EXISTS public.commercial_waivers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  bill_number TEXT,
  invoice_numbers TEXT[] NOT NULL DEFAULT '{}',
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  cashier_id TEXT NOT NULL,
  cashier_name TEXT NOT NULL,
  waiver_status TEXT NOT NULL DEFAULT 'RECORDED'
    CHECK (waiver_status = 'RECORDED'),
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS commercial_waivers_tenant_session_created_idx
  ON public.commercial_waivers (tenant_id, session_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS commercial_waivers_tenant_operation_idx
  ON public.commercial_waivers (tenant_id, (data ->> 'operationId'))
  WHERE nullif(data ->> 'operationId', '') IS NOT NULL;

ALTER TABLE public.commercial_waivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commercial_waivers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_select_commercial_waivers
  ON public.commercial_waivers;
CREATE POLICY tenant_select_commercial_waivers
  ON public.commercial_waivers
  FOR SELECT TO authenticated
  USING (tenant_id = public.jwt_tenant_id());

DROP POLICY IF EXISTS tenant_insert_commercial_waivers
  ON public.commercial_waivers;
CREATE POLICY tenant_insert_commercial_waivers
  ON public.commercial_waivers
  FOR INSERT TO authenticated
  WITH CHECK (tenant_id = public.jwt_tenant_id());

REVOKE ALL ON public.commercial_waivers FROM anon;
REVOKE ALL ON public.commercial_waivers FROM authenticated;
GRANT SELECT, INSERT ON public.commercial_waivers TO authenticated;
