-- Release 6: Durable SSE Replay + Transactional Sync Outbox

CREATE TABLE IF NOT EXISTS anchor_local_realtime_events (
  seq BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_anchor_realtime_events_tenant_seq
  ON anchor_local_realtime_events(tenant_id, seq);

CREATE TABLE IF NOT EXISTS anchor_local_sync_outbox (
  seq BIGSERIAL PRIMARY KEY,
  table_name TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('UPSERT', 'DELETE')),
  pk_values JSONB NOT NULL,
  tenant_id TEXT,
  row_data JSONB,
  acked_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_anchor_sync_outbox_unacked
  ON anchor_local_sync_outbox(seq) WHERE acked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_anchor_sync_outbox_table_unacked
  ON anchor_local_sync_outbox(table_name, seq) WHERE acked_at IS NULL;

CREATE OR REPLACE FUNCTION anchor_enqueue_sync_outbox()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_src JSONB;
  v_pk JSONB := '{}'::jsonb;
  v_row_data JSONB;
  v_col TEXT;
  v_pk_cols TEXT[];
  v_omit_cols TEXT[];
  v_op TEXT;
  v_tenant_id TEXT;
BEGIN
  v_src := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  v_pk_cols := string_to_array(COALESCE(TG_ARGV[0], 'id'), ',');

  FOREACH v_col IN ARRAY v_pk_cols LOOP
    v_col := btrim(v_col);
    IF v_col <> '' THEN
      v_pk := jsonb_set(v_pk, ARRAY[v_col], COALESCE(v_src -> v_col, 'null'::jsonb), TRUE);
    END IF;
  END LOOP;

  v_tenant_id := COALESCE(
    v_src ->> 'tenant_id',
    CASE WHEN TG_TABLE_NAME = 'anchor_local_tenants' THEN v_src ->> 'id' ELSE NULL END
  );

  IF TG_OP = 'DELETE' THEN
    v_op := 'DELETE';
    v_row_data := NULL;
  ELSE
    v_op := 'UPSERT';
    v_row_data := v_src;
    IF TG_NARGS > 1 AND COALESCE(TG_ARGV[1], '') <> '' THEN
      v_omit_cols := string_to_array(TG_ARGV[1], ',');
      FOREACH v_col IN ARRAY v_omit_cols LOOP
        v_col := btrim(v_col);
        IF v_col <> '' THEN
          v_row_data := v_row_data - v_col;
        END IF;
      END LOOP;
    END IF;
  END IF;

  INSERT INTO anchor_local_sync_outbox (table_name, operation, pk_values, tenant_id, row_data)
  VALUES (TG_TABLE_NAME, v_op, v_pk, v_tenant_id, v_row_data);

  RETURN COALESCE(NEW, OLD);
END;
$$;

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('anchor_audit_events', 'id', ''),
      ('anchor_local_attendance', 'id', ''),
      ('anchor_local_bill_revisions', 'id', ''),
      ('anchor_local_cancellation_requests', 'id', ''),
      ('anchor_local_cash_registers', 'id', ''),
      ('anchor_local_commercial_waivers', 'id', ''),
      ('anchor_local_devices', 'id', ''),
      ('anchor_local_dining_areas', 'id', ''),
      ('anchor_local_disposition_policies', 'id', ''),
      ('anchor_local_goods_receipt_notes', 'id', ''),
      ('anchor_local_inventory', 'uuid', ''),
      ('anchor_local_inventory_categories', 'id', ''),
      ('anchor_local_inventory_requests', 'id', ''),
      ('anchor_local_inventory_uoms', 'id', ''),
      ('anchor_local_invoice_corrections', 'id', ''),
      ('anchor_local_invoice_sequences', 'tenant_id,financial_year,prefix', ''),
      ('anchor_local_invoices', 'id', ''),
      ('anchor_local_menu_items', 'id', ''),
      ('anchor_local_operational_records', 'tenant_id,collection,id', ''),
      ('anchor_local_orders', 'id', ''),
      ('anchor_local_payment_allocations', 'id', ''),
      ('anchor_local_payments', 'id', ''),
      ('anchor_local_prepared_item_holds', 'id', ''),
      ('anchor_local_print_jobs', 'id', ''),
      ('anchor_local_printers', 'id', ''),
      ('anchor_local_purchase_orders', 'id', ''),
      ('anchor_local_recipe_ingredients', 'id', ''),
      ('anchor_local_recipes', 'id', ''),
      ('anchor_local_register_transactions', 'id', ''),
      ('anchor_local_retail_categories', 'id', ''),
      ('anchor_local_retail_products', 'id', ''),
      ('anchor_local_retail_sales', 'id', ''),
      ('anchor_local_roles', 'tenant_id,id', ''),
      ('anchor_local_session_audit_logs', 'id', ''),
      ('anchor_local_settlements', 'id', ''),
      ('anchor_local_shift_registers', 'id', ''),
      ('anchor_local_staff', 'id', 'pin_hash'),
      ('anchor_local_stock_adjustments', 'id', ''),
      ('anchor_local_stock_balances', 'id', ''),
      ('anchor_local_stock_counts', 'id', ''),
      ('anchor_local_stock_issues', 'id', ''),
      ('anchor_local_stock_operations', 'id', ''),
      ('anchor_local_stock_transactions', 'id', ''),
      ('anchor_local_stock_transfers', 'id', ''),
      ('anchor_local_storage_locations', 'id', ''),
      ('anchor_local_suppliers', 'id', ''),
      ('anchor_local_system_config', 'id', ''),
      ('anchor_local_table_sessions', 'id', ''),
      ('anchor_local_tables', 'id', ''),
      ('anchor_local_tax_audit_log', 'id', ''),
      ('anchor_local_tax_configurations', 'id', ''),
      ('anchor_local_tenants', 'id', ''),
      ('anchor_local_tickets', 'id', ''),
      ('anchor_print_jobs', 'id', '')
    ) AS t(tbl, pk_cols, omit_cols)
  LOOP
    IF to_regclass('public.' || rec.tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_anchor_sync_outbox ON %I', rec.tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_anchor_sync_outbox AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION anchor_enqueue_sync_outbox(%L, %L)',
        rec.tbl, rec.pk_cols, rec.omit_cols
      );
    END IF;
  END LOOP;
END;
$$;
