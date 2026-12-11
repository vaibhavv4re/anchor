-- Phase 9 (009): Full LAN domain parity tables (governance, shifts, attendance, config, retail/ops)

CREATE TABLE IF NOT EXISTS anchor_local_invoice_corrections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  invoice_id TEXT,
  session_id TEXT,
  correction_type TEXT,
  status TEXT NOT NULL DEFAULT 'APPLIED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_inv_corr_tenant ON anchor_local_invoice_corrections(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS anchor_local_commercial_waivers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id TEXT,
  bill_revision_id TEXT,
  waiver_type TEXT,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'APPROVED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_waivers_tenant ON anchor_local_commercial_waivers(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS anchor_local_shift_registers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  status TEXT NOT NULL DEFAULT 'OPEN',
  opened_by TEXT,
  closed_by TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_shifts_tenant ON anchor_local_shift_registers(tenant_id, status, opened_at DESC);

CREATE TABLE IF NOT EXISTS anchor_local_attendance (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  employee_id TEXT,
  work_date TEXT,
  status TEXT NOT NULL DEFAULT 'CLOCKED_IN',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_attendance_tenant ON anchor_local_attendance(tenant_id, work_date, employee_id);

CREATE TABLE IF NOT EXISTS anchor_local_system_config (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  section TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_sys_cfg_tenant ON anchor_local_system_config(tenant_id, section);

CREATE TABLE IF NOT EXISTS anchor_local_operational_records (
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, collection, id)
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_ops_rec_col ON anchor_local_operational_records(tenant_id, collection, created_at DESC);
