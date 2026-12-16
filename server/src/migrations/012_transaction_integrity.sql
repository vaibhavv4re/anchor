-- Release 2 (012): Transaction integrity — settlements, payment-to-invoice allocations,
-- and DB-level idempotency / duplicate-settlement constraints.

CREATE TABLE IF NOT EXISTS anchor_local_settlements (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id TEXT NOT NULL REFERENCES anchor_local_table_sessions(id),
  bill_revision_id TEXT REFERENCES anchor_local_bill_revisions(id),
  correlation_id TEXT NOT NULL,
  grand_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  tendered_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('SETTLED', 'REVERSED')),
  settled_by TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, correlation_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_anchor_local_settlements_active_session
  ON anchor_local_settlements(tenant_id, session_id)
  WHERE status = 'SETTLED';

CREATE TABLE IF NOT EXISTS anchor_local_payment_allocations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  settlement_id TEXT NOT NULL REFERENCES anchor_local_settlements(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL REFERENCES anchor_local_payments(id) ON DELETE CASCADE,
  invoice_id TEXT NOT NULL REFERENCES anchor_local_invoices(id) ON DELETE CASCADE,
  bill_class TEXT NOT NULL CHECK (bill_class IN ('FOOD', 'BAR', 'COMBINED')),
  allocated_amount NUMERIC(12,2) NOT NULL CHECK (allocated_amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (payment_id, invoice_id)
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_pay_alloc_settlement ON anchor_local_payment_allocations(tenant_id, settlement_id);
CREATE INDEX IF NOT EXISTS idx_anchor_local_pay_alloc_invoice ON anchor_local_payment_allocations(tenant_id, invoice_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_anchor_local_invoices_corr_class
  ON anchor_local_invoices(tenant_id, correlation_id, bill_class)
  WHERE correlation_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_anchor_local_invoices_session_class
  ON anchor_local_invoices(tenant_id, session_id, bill_class)
  WHERE session_id IS NOT NULL AND status = 'ISSUED';

CREATE INDEX IF NOT EXISTS idx_anchor_local_payments_corr
  ON anchor_local_payments(tenant_id, correlation_id)
  WHERE correlation_id IS NOT NULL;
