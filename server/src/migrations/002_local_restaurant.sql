CREATE TABLE IF NOT EXISTS anchor_local_tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS anchor_local_staff (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  name TEXT NOT NULL, role_id TEXT NOT NULL, workspace TEXT NOT NULL,
  pin_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_staff_tenant ON anchor_local_staff(tenant_id,status);
CREATE TABLE IF NOT EXISTS anchor_local_sessions (
  id UUID PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  staff_id TEXT NOT NULL REFERENCES anchor_local_staff(id), token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_sessions_live ON anchor_local_sessions(token_hash,expires_at) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS anchor_local_dining_areas (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  area_code TEXT, area_name TEXT NOT NULL, area_type TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE',
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS anchor_local_tables (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  area_id TEXT NOT NULL REFERENCES anchor_local_dining_areas(id),
  table_code TEXT NOT NULL, seats INTEGER NOT NULL DEFAULT 4, shape TEXT NOT NULL DEFAULT 'SQUARE',
  status TEXT NOT NULL DEFAULT 'ACTIVE', sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(tenant_id,table_code)
);
CREATE TABLE IF NOT EXISTS anchor_local_menu_items (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  item_code TEXT NOT NULL, item_name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'GENERAL',
  selling_price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK(selling_price>=0),
  tax_profile TEXT NOT NULL DEFAULT 'GST_5', dietary_type TEXT NOT NULL DEFAULT 'VEG',
  routing TEXT NOT NULL DEFAULT 'KITCHEN_LINE', availability_status TEXT NOT NULL DEFAULT 'AVAILABLE',
  lifecycle_status TEXT NOT NULL DEFAULT 'ACTIVE', UNIQUE(tenant_id,item_code)
);
CREATE TABLE IF NOT EXISTS anchor_local_table_sessions (
  id UUID PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  table_id TEXT NOT NULL REFERENCES anchor_local_tables(id), table_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OCCUPIED', bill_status TEXT NOT NULL DEFAULT 'UNBILLED',
  opened_by TEXT NOT NULL REFERENCES anchor_local_staff(id), opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_anchor_local_open_table ON anchor_local_table_sessions(tenant_id,table_id) WHERE status='OCCUPIED';
CREATE TABLE IF NOT EXISTS anchor_local_orders (
  id UUID PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  session_id UUID NOT NULL REFERENCES anchor_local_table_sessions(id),
  idempotency_key TEXT NOT NULL, payload JSONB NOT NULL, subtotal NUMERIC(12,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(tenant_id,idempotency_key)
);
CREATE TABLE IF NOT EXISTS anchor_local_tickets (
  id UUID PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  order_id UUID NOT NULL REFERENCES anchor_local_orders(id), station TEXT NOT NULL CHECK(station IN ('KITCHEN','BAR')),
  payload JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'QUEUED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_ticket_queue ON anchor_local_tickets(tenant_id,station,status,created_at);

-- Request fingerprint prevents reusing an idempotency key for a different order.
ALTER TABLE anchor_local_orders ADD COLUMN IF NOT EXISTS request_hash TEXT;
