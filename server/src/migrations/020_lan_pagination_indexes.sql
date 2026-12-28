-- LAN pagination support: deterministic tenant-scoped paginated ordering indexes.
-- Queries currently use bounded page/offset pagination; these indexes keep page reads
-- predictable as local transaction history grows. Additive and safe to re-run.

CREATE INDEX IF NOT EXISTS idx_anchor_local_orders_tenant_created_id
  ON anchor_local_orders (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_tickets_tenant_created_id
  ON anchor_local_tickets (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_bill_revisions_tenant_created_id
  ON anchor_local_bill_revisions (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_payments_tenant_created_id
  ON anchor_local_payments (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_invoices_tenant_created_id
  ON anchor_local_invoices (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_operational_records_tenant_collection_created_id
  ON anchor_local_operational_records (tenant_id, collection, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_sessions_tenant_opened_id
  ON anchor_local_table_sessions (tenant_id, opened_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_menu_items_tenant_category_name_id
  ON anchor_local_menu_items (tenant_id, category, item_name, id);

CREATE INDEX IF NOT EXISTS idx_anchor_local_cash_registers_tenant_created_id
  ON anchor_local_cash_registers (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_register_transactions_tenant_occurred_id
  ON anchor_local_register_transactions (tenant_id, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_anchor_local_session_audit_tenant_created_id
  ON anchor_local_session_audit_logs (tenant_id, created_at DESC, id DESC);
