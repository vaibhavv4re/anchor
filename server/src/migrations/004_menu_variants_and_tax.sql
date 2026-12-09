-- Phase 1 (004): Tenant profile, RBAC roles, devices, AC/Non-AC menu variants & tax config.
-- Strictly additive; preserves 001_local_platform, 002_local_restaurant and 003_order_idempotency.

ALTER TABLE anchor_local_tenants
  ADD COLUMN IF NOT EXISTS legal_name TEXT,
  ADD COLUMN IF NOT EXISTS profile_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE anchor_local_staff
  ADD COLUMN IF NOT EXISTS employee_code TEXT,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS anchor_local_roles (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  role_name TEXT NOT NULL,
  workspace TEXT NOT NULL,
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS anchor_local_devices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  device_name TEXT NOT NULL,
  device_type TEXT NOT NULL DEFAULT 'TABLET',
  workspace TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  last_seen_at TIMESTAMPTZ,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_devices_tenant ON anchor_local_devices(tenant_id, status);

ALTER TABLE anchor_local_dining_areas
  ADD COLUMN IF NOT EXISTS pricing_mode TEXT,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'anchor_local_dining_areas_pricing_mode_check'
      AND conrelid = 'anchor_local_dining_areas'::regclass
  ) THEN
    ALTER TABLE anchor_local_dining_areas
      ADD CONSTRAINT anchor_local_dining_areas_pricing_mode_check
      CHECK (pricing_mode IS NULL OR pricing_mode IN ('AC', 'NON_AC'));
  END IF;
END
$$;

ALTER TABLE anchor_local_tables
  ADD COLUMN IF NOT EXISTS table_number INTEGER,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE anchor_local_menu_items
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS selling_price_ac NUMERIC(12,2) CHECK (selling_price_ac IS NULL OR selling_price_ac >= 0),
  ADD COLUMN IF NOT EXISTS selling_price_non_ac NUMERIC(12,2) CHECK (selling_price_non_ac IS NULL OR selling_price_non_ac >= 0),
  ADD COLUMN IF NOT EXISTS is_market_price BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS has_variants BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS variants JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS linked_inventory_sku TEXT,
  ADD COLUMN IF NOT EXISTS consumption_mode TEXT,
  ADD COLUMN IF NOT EXISTS recipe_id TEXT,
  ADD COLUMN IF NOT EXISTS portion_size TEXT DEFAULT '1 Portion',
  ADD COLUMN IF NOT EXISTS recipe_notes TEXT,
  ADD COLUMN IF NOT EXISTS spiciness_level TEXT,
  ADD COLUMN IF NOT EXISTS region TEXT,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS anchor_local_tax_configurations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES anchor_local_tenants(id),
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_tax_audit_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  actor TEXT,
  action TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_tax_audit_tenant ON anchor_local_tax_audit_log(tenant_id, created_at DESC);
