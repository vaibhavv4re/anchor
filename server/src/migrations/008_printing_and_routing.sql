-- Phase 8 (008): Server-side printer configuration and durable KOT/BOT print queue

CREATE TABLE IF NOT EXISTS anchor_local_printers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  name TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('KITCHEN', 'BAR', 'CASHIER')),
  transport TEXT NOT NULL DEFAULT 'WINDOWS_SPOOLER' CHECK (transport IN ('WINDOWS_SPOOLER', 'RAW_TCP_9100')),
  target TEXT NOT NULL,
  agent_id TEXT,
  paper_width_mm INTEGER NOT NULL DEFAULT 80 CHECK (paper_width_mm IN (58, 80)),
  copies INTEGER NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 5),
  auto_print BOOLEAN NOT NULL DEFAULT TRUE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_printers_tenant ON anchor_local_printers(tenant_id, station, enabled);

CREATE TABLE IF NOT EXISTS anchor_local_print_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  printer_id TEXT NOT NULL REFERENCES anchor_local_printers(id) ON DELETE CASCADE,
  station TEXT NOT NULL CHECK (station IN ('KITCHEN', 'BAR', 'CASHIER')),
  document_type TEXT NOT NULL CHECK (document_type IN ('KOT', 'BOT', 'BILL', 'INVOICE', 'TEST')),
  reference_id TEXT,
  idempotency_key TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  escpos_base64 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'DISPATCHED', 'PRINTED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  printed_at TIMESTAMPTZ,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_print_jobs_queue ON anchor_local_print_jobs(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_anchor_local_print_jobs_printer ON anchor_local_print_jobs(printer_id, status, created_at);
