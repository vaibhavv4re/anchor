-- Slice 1: Offers & Promotions
-- Tenant-scoped pricing timelines (BOGO / PERCENT / FLAT / FIXED_PRICE) that
-- drive the menu overlay, order-time snapshots and bill line discounts.

CREATE TABLE IF NOT EXISTS anchor_local_offers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  code TEXT,
  name TEXT NOT NULL,
  offer_type TEXT NOT NULL DEFAULT 'PERCENT',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  priority INTEGER NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_anchor_local_offers_tenant
  ON anchor_local_offers(tenant_id, status, priority DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_anchor_local_offers_tenant_code
  ON anchor_local_offers(tenant_id, lower(code))
  WHERE code IS NOT NULL AND code <> '' AND status <> 'ARCHIVED';

-- 017 already ran on existing LAN installs, so register this table with the
-- sync outbox trigger explicitly (new installs get it here as well).
DROP TRIGGER IF EXISTS trg_anchor_sync_outbox ON anchor_local_offers;
CREATE TRIGGER trg_anchor_sync_outbox
  AFTER INSERT OR UPDATE OR DELETE ON anchor_local_offers
  FOR EACH ROW EXECUTE FUNCTION anchor_enqueue_sync_outbox('id', '');
