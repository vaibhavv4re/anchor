-- Append-only post-issuance invoice correction records.
-- Original invoices and payment rows remain immutable; the full correction,
-- tax delta, settlement and audit snapshot is stored in data JSONB.
CREATE TABLE IF NOT EXISTS public.invoice_corrections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  invoice_numbers TEXT[] NOT NULL DEFAULT '{}',
  correction_status TEXT NOT NULL DEFAULT 'RECORDED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT invoice_corrections_status_check
    CHECK (correction_status IN ('RECORDED'))
);

CREATE INDEX IF NOT EXISTS invoice_corrections_tenant_session_created_idx
  ON public.invoice_corrections (tenant_id, session_id, created_at DESC);

ALTER TABLE public.invoice_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_corrections FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_invoice_corrections
  ON public.invoice_corrections;

CREATE POLICY tenant_isolation_invoice_corrections
  ON public.invoice_corrections
  FOR ALL TO authenticated
  USING (tenant_id = public.jwt_tenant_id())
  WITH CHECK (tenant_id = public.jwt_tenant_id());

REVOKE ALL ON public.invoice_corrections FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.invoice_corrections TO authenticated;
