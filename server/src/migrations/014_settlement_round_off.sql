-- Release 2 (014): Authoritative ceiling round-off accounting across bill revisions,
-- settlements, invoices, payments, and payment allocations.

ALTER TABLE anchor_local_bill_revisions
  ADD COLUMN IF NOT EXISTS bill_total_before_rounding NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS round_off_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS grand_total_payable NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE anchor_local_settlements
  ADD COLUMN IF NOT EXISTS bill_total_before_rounding NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS round_off_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS grand_total_payable NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE anchor_local_invoices
  ADD COLUMN IF NOT EXISTS bill_total_before_rounding NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS round_off_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS grand_total_payable NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE anchor_local_payments
  ADD COLUMN IF NOT EXISTS bill_total_before_rounding NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS round_off_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS grand_total_payable NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE anchor_local_payment_allocations
  ADD COLUMN IF NOT EXISTS allocation_type TEXT NOT NULL DEFAULT 'INVOICE'
    CHECK (allocation_type IN ('INVOICE', 'ROUND_OFF'));

ALTER TABLE anchor_local_payment_allocations
  ALTER COLUMN invoice_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_anchor_local_pay_alloc_roundoff
  ON anchor_local_payment_allocations(payment_id, allocation_type)
  WHERE allocation_type = 'ROUND_OFF';
