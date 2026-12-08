-- Tenant-scoped persistence and atomic serial allocation for post-issuance corrections.
CREATE SCHEMA IF NOT EXISTS private;
-- Correction rows are immutable per tenant/session; retry upserts may only repeat
-- the exact same payload. Original invoices and payment rows are never rewritten.

CREATE OR REPLACE FUNCTION public.jwt_tenant_id()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $tenant$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::json ->> 'tenant_id';
$tenant$;

CREATE TABLE IF NOT EXISTS public.invoice_corrections (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  status text NOT NULL DEFAULT 'RECORDED' CHECK (status = 'RECORDED'),
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_invoice_corrections_tenant_session UNIQUE (tenant_id, session_id)
);

ALTER TABLE public.invoice_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_corrections FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_invoice_corrections ON public.invoice_corrections;
CREATE POLICY tenant_isolation_invoice_corrections
  ON public.invoice_corrections
  USING (tenant_id = public.jwt_tenant_id())
  WITH CHECK (tenant_id = public.jwt_tenant_id());

-- The DataGateway uses idempotent upserts. Permit those while a trigger below
-- prevents changes to the financial correction payload after the first insert.
REVOKE ALL ON public.invoice_corrections FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.invoice_corrections TO authenticated;

CREATE OR REPLACE FUNCTION private.reject_invoice_correction_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
     OR OLD.session_id IS DISTINCT FROM NEW.session_id
     OR OLD.status IS DISTINCT FROM NEW.status
     OR OLD.data IS DISTINCT FROM NEW.data
 THEN
    RAISE EXCEPTION 'INVOICE_CORRECTIONS_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.reject_invoice_correction_mutation() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_invoice_corrections_immutable ON public.invoice_corrections;
CREATE TRIGGER trg_invoice_corrections_immutable
  BEFORE UPDATE ON public.invoice_corrections
  FOR EACH ROW EXECUTE FUNCTION private.reject_invoice_correction_mutation();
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

-- Keep the privileged allocator outside the exposed Data API schema.

CREATE OR REPLACE FUNCTION private.allocate_invoice_correction_document_number(
  p_tenant_id text,
  p_document_series text,
  p_financial_year text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sequence bigint;
BEGIN
  IF p_tenant_id IS NULL OR btrim(p_tenant_id) = ''
     OR p_document_series IS NULL
     OR p_document_series NOT IN ('GSCN', 'GSDN', 'MVCN', 'MVDN', 'SCAN', 'SCDN')
     OR p_financial_year IS NULL
     OR p_financial_year !~ '^20[0-9]{2}-[0-9]{2}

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

REVOKE ALL ON FUNCTION private.allocate_invoice_correction_document_number(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.allocate_invoice_correction_document_number(text, text, text) TO authenticated;

-- Public wrapper is SECURITY INVOKER and only exposes the narrow allocation action.
CREATE OR REPLACE FUNCTION public.allocate_invoice_correction_document_number(
  p_tenant_id text,
  p_document_series text,
  p_financial_year text
) RETURNS text
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT private.allocate_invoice_correction_document_number($1, $2, $3);
$$;

REVOKE ALL ON FUNCTION public.allocate_invoice_correction_document_number(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_invoice_correction_document_number(text, text, text) TO authenticated;
 THEN
    RAISE EXCEPTION 'INVALID_CORRECTION_DOCUMENT_SEQUENCE_REQUEST';
  END IF;
  IF split_part(p_financial_year, '-', 2) <> right((split_part(p_financial_year, '-', 1)::integer + 1)::text, 2) THEN
    RAISE EXCEPTION 'INVALID_CORRECTION_FINANCIAL_YEAR';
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

REVOKE ALL ON FUNCTION private.allocate_invoice_correction_document_number(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.allocate_invoice_correction_document_number(text, text, text) TO authenticated;

-- Public wrapper is SECURITY INVOKER and only exposes the narrow allocation action.
CREATE OR REPLACE FUNCTION public.allocate_invoice_correction_document_number(
  p_tenant_id text,
  p_document_series text,
  p_financial_year text
) RETURNS text
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT private.allocate_invoice_correction_document_number($1, $2, $3);
$$;

REVOKE ALL ON FUNCTION public.allocate_invoice_correction_document_number(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_invoice_correction_document_number(text, text, text) TO authenticated;
