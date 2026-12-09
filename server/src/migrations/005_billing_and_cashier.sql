-- Phase 1 (005): Table session extensions, bill revisions, split food/bar invoices,
-- immutable payments, cash registers, and order governance/cancellation workflows.

ALTER TABLE anchor_local_table_sessions
  ADD COLUMN IF NOT EXISTS table_number INTEGER,
  ADD COLUMN IF NOT EXISTS waiter_id TEXT,
  ADD COLUMN IF NOT EXISTS waiter_name TEXT,
  ADD COLUMN IF NOT EXISTS guest_count INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS pricing_mode TEXT,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE anchor_local_orders
  ADD COLUMN IF NOT EXISTS order_number TEXT,
  ADD COLUMN IF NOT EXISTS order_status TEXT NOT NULL DEFAULT 'CONFIRMED',
  ADD COLUMN IF NOT EXISTS created_by TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_anchor_local_orders_session ON anchor_local_orders(tenant_id, session_id, created_at);

ALTER TABLE anchor_local_tickets
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS anchor_local_bill_revisions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id UUID NOT NULL REFERENCES anchor_local_table_sessions(id),
  bill_number TEXT NOT NULL,
  revision_number INTEGER NOT NULL DEFAULT 1,
  subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
  discounts_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  service_charge_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  grand_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  revision_status TEXT NOT NULL DEFAULT 'GENERATED',
  invoice_status TEXT NOT NULL DEFAULT 'NOT_ISSUED',
  payment_status TEXT NOT NULL DEFAULT 'UNPAID',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, bill_number, revision_number)
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_bill_rev_session ON anchor_local_bill_revisions(tenant_id, session_id, revision_number DESC);

CREATE TABLE IF NOT EXISTS anchor_local_invoice_sequences (
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  financial_year TEXT NOT NULL,
  prefix TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, financial_year, prefix)
);

CREATE TABLE IF NOT EXISTS anchor_local_invoices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id UUID REFERENCES anchor_local_table_sessions(id),
  bill_revision_id TEXT REFERENCES anchor_local_bill_revisions(id),
  invoice_number TEXT NOT NULL,
  bill_number TEXT,
  bill_class TEXT NOT NULL DEFAULT 'COMBINED' CHECK (bill_class IN ('FOOD', 'BAR', 'COMBINED')),
  financial_year TEXT,
  gross_sales NUMERIC(12,2) NOT NULL DEFAULT 0,
  discounts_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  taxable_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  service_charge_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  grand_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ISSUED',
  correlation_id TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, invoice_number)
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_invoices_session ON anchor_local_invoices(tenant_id, session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS anchor_local_payments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id UUID REFERENCES anchor_local_table_sessions(id),
  invoice_id TEXT REFERENCES anchor_local_invoices(id),
  bill_number TEXT,
  invoice_number TEXT,
  settlement_id TEXT,
  correlation_id TEXT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH', 'UPI', 'CARD')),
  reference_no TEXT,
  status TEXT NOT NULL DEFAULT 'SETTLED',
  received_by TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_payments_session ON anchor_local_payments(tenant_id, session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS anchor_local_cash_registers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  register_id TEXT NOT NULL,
  business_unit TEXT NOT NULL DEFAULT 'RESTAURANT',
  status TEXT NOT NULL DEFAULT 'OPEN',
  operator_name TEXT,
  opening_balance NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_in NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_out NUMERIC(12,2) NOT NULL DEFAULT 0,
  refunds NUMERIC(12,2) NOT NULL DEFAULT 0,
  expected_closing NUMERIC(12,2) NOT NULL DEFAULT 0,
  physical_closing NUMERIC(12,2) NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  opened_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_cash_reg_tenant ON anchor_local_cash_registers(tenant_id, register_id, status);

CREATE TABLE IF NOT EXISTS anchor_local_register_transactions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  register_id TEXT NOT NULL,
  business_unit TEXT NOT NULL DEFAULT 'RESTAURANT',
  transaction_type TEXT NOT NULL,
  payment_method TEXT,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  reference_type TEXT,
  reference_id TEXT,
  correlation_id TEXT,
  performed_by TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_anchor_local_reg_txn_corr UNIQUE (tenant_id, correlation_id, register_id, transaction_type)
);

CREATE TABLE IF NOT EXISTS anchor_local_session_audit_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id UUID REFERENCES anchor_local_table_sessions(id),
  event_type TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_cancellation_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id UUID REFERENCES anchor_local_table_sessions(id),
  order_id UUID REFERENCES anchor_local_orders(id),
  order_line_id TEXT,
  ticket_id UUID REFERENCES anchor_local_tickets(id),
  station TEXT NOT NULL DEFAULT 'KITCHEN' CHECK (station IN ('KITCHEN', 'BAR')),
  item_code TEXT,
  item_name TEXT,
  quantity NUMERIC(12,4) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  reason_code TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_prepared_item_holds (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  source_session_id UUID,
  source_order_id UUID,
  source_order_line_id TEXT,
  source_ticket_id UUID,
  source_request_id TEXT REFERENCES anchor_local_cancellation_requests(id),
  station TEXT NOT NULL DEFAULT 'KITCHEN',
  item_code TEXT,
  item_name TEXT,
  quantity NUMERIC(12,4) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'HELD',
  consumed_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  waste_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  hold_created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  hold_expires_at TIMESTAMPTZ,
  lineage TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_disposition_policies (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
