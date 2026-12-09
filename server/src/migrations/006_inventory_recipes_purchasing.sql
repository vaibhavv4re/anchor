-- Phase 1 (006): Inventory master, recipes/BOM, immutable stock ledger, purchasing & retail.

CREATE TABLE IF NOT EXISTS anchor_local_inventory_categories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  category_code TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_type TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, category_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_inventory_uoms (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  uom_code TEXT NOT NULL,
  uom_name TEXT NOT NULL,
  uom_family TEXT,
  is_base_unit BOOLEAN NOT NULL DEFAULT TRUE,
  conversion_factor NUMERIC(12,4) NOT NULL DEFAULT 1,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, uom_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_storage_locations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  location_code TEXT NOT NULL,
  location_name TEXT NOT NULL,
  parent_location_code TEXT,
  storage_type TEXT NOT NULL DEFAULT 'WAREHOUSE',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, location_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_suppliers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  supplier_code TEXT NOT NULL,
  supplier_name TEXT NOT NULL,
  primary_contact TEXT,
  phone TEXT,
  email TEXT,
  gstin TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, supplier_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_inventory (
  uuid TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  item_code TEXT NOT NULL,
  item_name TEXT NOT NULL,
  item_type TEXT NOT NULL,
  category_code TEXT,
  base_uom TEXT,
  opening_stock NUMERIC(12,4) NOT NULL DEFAULT 0,
  reorder_level NUMERIC(12,4) NOT NULL DEFAULT 0,
  unit_valuation NUMERIC(12,2) NOT NULL DEFAULT 0,
  default_location_code TEXT,
  default_supplier_code TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, item_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_recipes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  recipe_code TEXT NOT NULL,
  recipe_name TEXT NOT NULL,
  menu_item_id TEXT,
  version TEXT NOT NULL DEFAULT 'v1.0',
  status TEXT NOT NULL DEFAULT 'DRAFT',
  yield_quantity NUMERIC(12,4) NOT NULL DEFAULT 1,
  yield_uom TEXT NOT NULL DEFAULT 'PORTION',
  portion_count INTEGER NOT NULL DEFAULT 1,
  prep_time_minutes INTEGER NOT NULL DEFAULT 15,
  cook_time_minutes INTEGER NOT NULL DEFAULT 15,
  total_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  cost_per_portion NUMERIC(12,2) NOT NULL DEFAULT 0,
  cost_snapshot_at_approval JSONB,
  instructions TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, recipe_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_recipe_ingredients (
  id TEXT PRIMARY KEY,
  recipe_id TEXT NOT NULL REFERENCES anchor_local_recipes(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  inventory_item_code TEXT NOT NULL,
  inventory_item_name TEXT NOT NULL,
  item_type TEXT NOT NULL DEFAULT 'RAW_MATERIAL',
  quantity NUMERIC(12,4) NOT NULL DEFAULT 0,
  uom TEXT NOT NULL DEFAULT 'KG',
  recipe_wastage_percent NUMERIC(6,2) NOT NULL DEFAULT 0,
  unit_cost_snapshot NUMERIC(12,2) NOT NULL DEFAULT 0,
  line_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_recipe_ing_recipe ON anchor_local_recipe_ingredients(tenant_id, recipe_id);

CREATE TABLE IF NOT EXISTS anchor_local_stock_balances (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  location_code TEXT NOT NULL,
  item_code TEXT NOT NULL,
  quantity NUMERIC(12,4) NOT NULL DEFAULT 0,
  unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  valuation NUMERIC(12,2) NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, location_code, item_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_stock_operations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  operation_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  reference_line_id TEXT,
  recipe_id TEXT,
  recipe_version TEXT NOT NULL DEFAULT 'v1.0',
  occurred_at TIMESTAMPTZ NOT NULL,
  performed_by TEXT NOT NULL DEFAULT 'System',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_anchor_local_stock_op_idempotency UNIQUE (tenant_id, operation_id)
);

CREATE TABLE IF NOT EXISTS anchor_local_stock_transactions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  operation_id TEXT NOT NULL,
  transaction_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'POSTED',
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  reference_line_id TEXT,
  recipe_id TEXT,
  recipe_version TEXT NOT NULL DEFAULT 'v1.0',
  reversal_of_operation_id TEXT,
  reversal_reason TEXT,
  item_code TEXT NOT NULL,
  item_name TEXT,
  location_code TEXT NOT NULL,
  quantity NUMERIC(12,4) NOT NULL,
  uom TEXT NOT NULL,
  unit_cost NUMERIC(10,2) NOT NULL,
  total_cost NUMERIC(12,2) NOT NULL,
  performed_by TEXT NOT NULL DEFAULT 'System',
  correlation_id TEXT,
  notes TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_anchor_local_stock_txn_qty CHECK (quantity != 0),
  CONSTRAINT uq_anchor_local_stock_txn_op_item_loc UNIQUE (tenant_id, operation_id, item_code, location_code)
);

CREATE TABLE IF NOT EXISTS anchor_local_purchase_orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  po_number TEXT,
  supplier_code TEXT,
  supplier_name TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_goods_receipt_notes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  grn_number TEXT,
  po_number TEXT,
  supplier_code TEXT,
  status TEXT NOT NULL DEFAULT 'POSTED',
  total_received_value NUMERIC(12,2) NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_stock_transfers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  transfer_number TEXT,
  from_location_code TEXT,
  to_location_code TEXT,
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_stock_issues (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  issue_number TEXT,
  location_code TEXT,
  department TEXT,
  status TEXT NOT NULL DEFAULT 'POSTED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_stock_adjustments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  adjustment_number TEXT,
  location_code TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'POSTED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_stock_counts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  count_number TEXT,
  location_code TEXT,
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_inventory_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  request_number TEXT,
  department TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_retail_categories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_code TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS anchor_local_retail_products (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  product_code TEXT,
  item_code TEXT,
  name TEXT,
  brand TEXT,
  vintage TEXT,
  region TEXT,
  country TEXT,
  varietal TEXT,
  bottle_size TEXT,
  mrp NUMERIC(12,2) NOT NULL DEFAULT 0,
  selling_price NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax_category TEXT,
  barcode TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS anchor_local_retail_sales (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  sale_number TEXT,
  business_unit TEXT NOT NULL DEFAULT 'RETAIL',
  register_id TEXT,
  status TEXT NOT NULL DEFAULT 'CONFIRMED',
  invoice_number TEXT,
  settlement_id TEXT,
  correlation_id TEXT,
  grand_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  customer_name TEXT,
  operator_name TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_anchor_local_retail_sale_corr UNIQUE (tenant_id, correlation_id)
);
