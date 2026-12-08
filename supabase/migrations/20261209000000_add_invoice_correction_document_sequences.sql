-- Tenant-scoped, atomic serial allocation for post-issuance correction notes.
-- The documents themselves remain nested in invoice_corrections.data so their
-- audit history is stored with the correction record.
CREATE TABLE IF NOT EXISTS public.invoice_correction_document_sequences (
  tenant_id text NOT NULL,
  document_series text NOT NULL,
  financial_year text NOT NULL,
  last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, document_series, financial_year)
);

ALTER TABLE public.invoice_correction_document_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_correction_document_sequences FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_invoice_correction_document_sequences
  ON public.invoice_correction_document_sequences;
CREATE POLICY tenant_isolation_invoice_correction_document_sequences
  ON public.invoice_correction_document_sequences
  USING (tenant_id = public.jwt_tenant_id())
  WITH CHECK (tenant_id = public.jwt_tenant_id());

REVOKE ALL ON public.invoice_correction_document_sequences FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.allocate_invoice_correction_document_number(
  p_tenant_id text,
  p_document_series text,
  p_financial_year text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sequence bigint;
BEGIN
  IF p_tenant_id IS NULL OR p_document_series NOT IN ('GSCN', 'GSDN', 'MVCN', 'MVDN', 'SCAN', 'SCDN')
     OR p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$' THEN
    RAISE EXCEPTION 'INVALID_CORRECTION_DOCUMENT_SEQUENCE_REQUEST';
  END IF;

  IF public.jwt_tenant_id() IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'TENANT_SCOPE_MISMATCH';
  END IF;

  INSERT INTO public.invoice_correction_document_sequences
    (tenant_id, document_series, financial_year, last_sequence, updated_at)
  VALUES (p_tenant_id, p_document_series, p_financial_year, 1, now())
  ON CONFLICT (tenant_id, document_series, financial_year)
  DO UPDATE SET
    last_sequence = public.invoice_correction_document_sequences.last_sequence + 1,
    updated_at = now()
  RETURNING last_sequence INTO v_sequence;

  RETURN p_document_series || '/' || right(p_financial_year, 5) || '/' || lpad(v_sequence::text, 4, '0');
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_invoice_correction_document_number(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.allocate_invoice_correction_document_number(text, text, text) TO authenticated;
