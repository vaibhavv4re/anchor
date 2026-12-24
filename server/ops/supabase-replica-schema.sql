-- Anchor LAN -> Dedicated Supabase Online Replica Schema
-- Generated directly from local PostgreSQL (anchor_lan).
-- Run ONCE in your new Supabase project's SQL Editor.
-- Security: pin_hash, anchor_local_sessions (bearer tokens), and idempotency keys are EXCLUDED.
-- RLS is enabled with NO public/anon policies: only the Secret/service_role key can upsert,
-- and your future MCP server should use a dedicated read-only PostgreSQL role.

CREATE TABLE IF NOT EXISTS public."anchor_audit_events" (
  "id" BIGINT NOT NULL,
  "tenant_id" TEXT,
  "actor_id" TEXT,
  "action" TEXT,
  "entity_type" TEXT,
  "entity_id" TEXT,
  "correlation_id" TEXT,
  "details" JSONB,
  "occurred_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_audit_events" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_attendance" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "employee_id" TEXT,
  "work_date" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_attendance" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_bill_revisions" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "bill_number" TEXT,
  "revision_number" INTEGER,
  "subtotal" NUMERIC(12,2),
  "discounts_total" NUMERIC(12,2),
  "service_charge_amount" NUMERIC(12,2),
  "tax_total" NUMERIC(12,2),
  "grand_total" NUMERIC(12,2),
  "revision_status" TEXT,
  "invoice_status" TEXT,
  "payment_status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_bill_revisions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_cancellation_requests" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "order_id" TEXT,
  "order_line_id" TEXT,
  "ticket_id" TEXT,
  "station" TEXT,
  "item_code" TEXT,
  "item_name" TEXT,
  "quantity" NUMERIC(12,4),
  "status" TEXT,
  "reason_code" TEXT,
  "decided_by" TEXT,
  "decided_at" TIMESTAMPTZ,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_cancellation_requests" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_cash_registers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "register_id" TEXT,
  "business_unit" TEXT,
  "status" TEXT,
  "operator_name" TEXT,
  "opening_balance" NUMERIC(12,2),
  "cash_in" NUMERIC(12,2),
  "cash_out" NUMERIC(12,2),
  "refunds" NUMERIC(12,2),
  "expected_closing" NUMERIC(12,2),
  "physical_closing" NUMERIC(12,2),
  "data" JSONB,
  "opened_at" TIMESTAMPTZ,
  "closed_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_cash_registers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_commercial_waivers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "bill_revision_id" TEXT,
  "waiver_type" TEXT,
  "amount" NUMERIC(12,2),
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_commercial_waivers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_devices" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "device_name" TEXT,
  "device_type" TEXT,
  "workspace" TEXT,
  "status" TEXT,
  "last_seen_at" TIMESTAMPTZ,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_devices" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_dining_areas" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "area_code" TEXT,
  "area_name" TEXT,
  "area_type" TEXT,
  "status" TEXT,
  "sort_order" INTEGER,
  "pricing_mode" TEXT,
  "data" JSONB,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_dining_areas" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_disposition_policies" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_disposition_policies" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_goods_receipt_notes" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "grn_number" TEXT,
  "po_number" TEXT,
  "supplier_code" TEXT,
  "status" TEXT,
  "total_received_value" NUMERIC(12,2),
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_goods_receipt_notes" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_inventory" (
  "uuid" TEXT NOT NULL,
  "tenant_id" TEXT,
  "item_code" TEXT,
  "item_name" TEXT,
  "item_type" TEXT,
  "category_code" TEXT,
  "base_uom" TEXT,
  "opening_stock" NUMERIC(12,4),
  "reorder_level" NUMERIC(12,4),
  "unit_valuation" NUMERIC(12,2),
  "default_location_code" TEXT,
  "default_supplier_code" TEXT,
  "version" INTEGER,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("uuid")
);
ALTER TABLE public."anchor_local_inventory" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_inventory_categories" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "category_code" TEXT,
  "category_name" TEXT,
  "category_type" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_inventory_categories" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_inventory_requests" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "request_number" TEXT,
  "department" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_inventory_requests" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_inventory_uoms" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "uom_code" TEXT,
  "uom_name" TEXT,
  "uom_family" TEXT,
  "is_base_unit" BOOLEAN,
  "conversion_factor" NUMERIC(12,4),
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_inventory_uoms" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_invoice_corrections" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "invoice_id" TEXT,
  "session_id" TEXT,
  "correction_type" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_invoice_corrections" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_invoice_sequences" (
  "tenant_id" TEXT NOT NULL,
  "financial_year" TEXT NOT NULL,
  "prefix" TEXT NOT NULL,
  "last_seq" INTEGER,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("tenant_id", "financial_year", "prefix")
);
ALTER TABLE public."anchor_local_invoice_sequences" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_invoices" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "bill_revision_id" TEXT,
  "invoice_number" TEXT,
  "bill_number" TEXT,
  "bill_class" TEXT,
  "financial_year" TEXT,
  "gross_sales" NUMERIC(12,2),
  "discounts_total" NUMERIC(12,2),
  "taxable_amount" NUMERIC(12,2),
  "tax_total" NUMERIC(12,2),
  "service_charge_amount" NUMERIC(12,2),
  "grand_total" NUMERIC(12,2),
  "status" TEXT,
  "correlation_id" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_invoices" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_menu_items" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "item_code" TEXT,
  "item_name" TEXT,
  "category" TEXT,
  "selling_price" NUMERIC(12,2),
  "tax_profile" TEXT,
  "dietary_type" TEXT,
  "routing" TEXT,
  "availability_status" TEXT,
  "lifecycle_status" TEXT,
  "description" TEXT,
  "selling_price_ac" NUMERIC(12,2),
  "selling_price_non_ac" NUMERIC(12,2),
  "is_market_price" BOOLEAN,
  "has_variants" BOOLEAN,
  "variants" JSONB,
  "linked_inventory_sku" TEXT,
  "consumption_mode" TEXT,
  "recipe_id" TEXT,
  "portion_size" TEXT,
  "recipe_notes" TEXT,
  "spiciness_level" TEXT,
  "region" TEXT,
  "data" JSONB,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_menu_items" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_offers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "code" TEXT,
  "name" TEXT,
  "offer_type" TEXT,
  "status" TEXT,
  "priority" INTEGER,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_offers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_operational_records" (
  "tenant_id" TEXT NOT NULL,
  "collection" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("tenant_id", "collection", "id")
);
ALTER TABLE public."anchor_local_operational_records" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_orders" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "idempotency_key" TEXT,
  "payload" JSONB,
  "subtotal" NUMERIC(12,2),
  "created_at" TIMESTAMPTZ,
  "request_hash" TEXT,
  "order_number" TEXT,
  "order_status" TEXT,
  "created_by" TEXT,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_orders" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_payments" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "invoice_id" TEXT,
  "bill_number" TEXT,
  "invoice_number" TEXT,
  "settlement_id" TEXT,
  "correlation_id" TEXT,
  "amount" NUMERIC(12,2),
  "payment_method" TEXT,
  "reference_no" TEXT,
  "status" TEXT,
  "received_by" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_payments" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_prepared_item_holds" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "source_session_id" TEXT,
  "source_order_id" TEXT,
  "source_order_line_id" TEXT,
  "source_ticket_id" TEXT,
  "source_request_id" TEXT,
  "station" TEXT,
  "item_code" TEXT,
  "item_name" TEXT,
  "quantity" NUMERIC(12,4),
  "status" TEXT,
  "consumed_cost" NUMERIC(12,2),
  "waste_amount" NUMERIC(12,2),
  "hold_created_at" TIMESTAMPTZ,
  "hold_expires_at" TIMESTAMPTZ,
  "lineage" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_prepared_item_holds" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_print_jobs" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "printer_id" TEXT,
  "station" TEXT,
  "document_type" TEXT,
  "reference_id" TEXT,
  "idempotency_key" TEXT,
  "payload" JSONB,
  "escpos_base64" TEXT,
  "status" TEXT,
  "attempts" INTEGER,
  "last_error" TEXT,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  "printed_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_print_jobs" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_printers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "name" TEXT,
  "station" TEXT,
  "transport" TEXT,
  "target" TEXT,
  "agent_id" TEXT,
  "paper_width_mm" INTEGER,
  "copies" INTEGER,
  "auto_print" BOOLEAN,
  "enabled" BOOLEAN,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_printers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_purchase_orders" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "po_number" TEXT,
  "supplier_code" TEXT,
  "supplier_name" TEXT,
  "status" TEXT,
  "total_amount" NUMERIC(12,2),
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_purchase_orders" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_recipe_ingredients" (
  "id" TEXT NOT NULL,
  "recipe_id" TEXT,
  "tenant_id" TEXT,
  "inventory_item_code" TEXT,
  "inventory_item_name" TEXT,
  "item_type" TEXT,
  "quantity" NUMERIC(12,4),
  "uom" TEXT,
  "recipe_wastage_percent" NUMERIC(6,2),
  "unit_cost_snapshot" NUMERIC(12,2),
  "line_cost" NUMERIC(12,2),
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_recipe_ingredients" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_recipes" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "recipe_code" TEXT,
  "recipe_name" TEXT,
  "menu_item_id" TEXT,
  "version" TEXT,
  "status" TEXT,
  "yield_quantity" NUMERIC(12,4),
  "yield_uom" TEXT,
  "portion_count" INTEGER,
  "prep_time_minutes" INTEGER,
  "cook_time_minutes" INTEGER,
  "total_cost" NUMERIC(12,2),
  "cost_per_portion" NUMERIC(12,2),
  "cost_snapshot_at_approval" JSONB,
  "instructions" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_recipes" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_register_transactions" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "register_id" TEXT,
  "business_unit" TEXT,
  "transaction_type" TEXT,
  "payment_method" TEXT,
  "amount" NUMERIC(12,2),
  "reference_type" TEXT,
  "reference_id" TEXT,
  "correlation_id" TEXT,
  "performed_by" TEXT,
  "occurred_at" TIMESTAMPTZ,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_register_transactions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_retail_categories" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "code" TEXT,
  "name" TEXT,
  "parent_code" TEXT,
  "sort_order" INTEGER,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_retail_categories" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_retail_products" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "product_code" TEXT,
  "item_code" TEXT,
  "name" TEXT,
  "brand" TEXT,
  "vintage" TEXT,
  "region" TEXT,
  "country" TEXT,
  "varietal" TEXT,
  "bottle_size" TEXT,
  "mrp" NUMERIC(12,2),
  "selling_price" NUMERIC(12,2),
  "tax_category" TEXT,
  "barcode" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_retail_products" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_retail_sales" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "sale_number" TEXT,
  "business_unit" TEXT,
  "register_id" TEXT,
  "status" TEXT,
  "invoice_number" TEXT,
  "settlement_id" TEXT,
  "correlation_id" TEXT,
  "grand_total" NUMERIC(12,2),
  "customer_name" TEXT,
  "operator_name" TEXT,
  "data" JSONB,
  "occurred_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_retail_sales" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_roles" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "role_name" TEXT,
  "workspace" TEXT,
  "permissions" JSONB,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("tenant_id", "id")
);
ALTER TABLE public."anchor_local_roles" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_session_audit_logs" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "session_id" TEXT,
  "event_type" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_session_audit_logs" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_shift_registers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "status" TEXT,
  "opened_by" TEXT,
  "closed_by" TEXT,
  "data" JSONB,
  "opened_at" TIMESTAMPTZ,
  "closed_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_shift_registers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_staff" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "name" TEXT,
  "role_id" TEXT,
  "workspace" TEXT,
  "status" TEXT,
  "created_at" TIMESTAMPTZ,
  "employee_code" TEXT,
  "data" JSONB,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_staff" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_adjustments" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "adjustment_number" TEXT,
  "location_code" TEXT,
  "reason" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_adjustments" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_balances" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "location_code" TEXT,
  "item_code" TEXT,
  "quantity" NUMERIC(12,4),
  "unit_cost" NUMERIC(12,2),
  "valuation" NUMERIC(12,2),
  "data" JSONB,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_balances" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_counts" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "count_number" TEXT,
  "location_code" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_counts" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_issues" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "issue_number" TEXT,
  "location_code" TEXT,
  "department" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_issues" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_operations" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "operation_id" TEXT,
  "operation_type" TEXT,
  "status" TEXT,
  "reference_type" TEXT,
  "reference_id" TEXT,
  "reference_line_id" TEXT,
  "recipe_id" TEXT,
  "recipe_version" TEXT,
  "occurred_at" TIMESTAMPTZ,
  "performed_by" TEXT,
  "metadata" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_operations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_transactions" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "operation_id" TEXT,
  "transaction_type" TEXT,
  "status" TEXT,
  "reference_type" TEXT,
  "reference_id" TEXT,
  "reference_line_id" TEXT,
  "recipe_id" TEXT,
  "recipe_version" TEXT,
  "reversal_of_operation_id" TEXT,
  "reversal_reason" TEXT,
  "item_code" TEXT,
  "item_name" TEXT,
  "location_code" TEXT,
  "quantity" NUMERIC(12,4),
  "uom" TEXT,
  "unit_cost" NUMERIC(10,2),
  "total_cost" NUMERIC(12,2),
  "performed_by" TEXT,
  "correlation_id" TEXT,
  "notes" TEXT,
  "data" JSONB,
  "occurred_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_transactions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_stock_transfers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "transfer_number" TEXT,
  "from_location_code" TEXT,
  "to_location_code" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_stock_transfers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_storage_locations" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "location_code" TEXT,
  "location_name" TEXT,
  "parent_location_code" TEXT,
  "storage_type" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_storage_locations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_suppliers" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "supplier_code" TEXT,
  "supplier_name" TEXT,
  "primary_contact" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "gstin" TEXT,
  "status" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_suppliers" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_system_config" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "section" TEXT,
  "data" JSONB,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_system_config" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_table_sessions" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "table_id" TEXT,
  "table_code" TEXT,
  "status" TEXT,
  "bill_status" TEXT,
  "opened_by" TEXT,
  "opened_at" TIMESTAMPTZ,
  "table_number" INTEGER,
  "waiter_id" TEXT,
  "waiter_name" TEXT,
  "guest_count" INTEGER,
  "pricing_mode" TEXT,
  "data" JSONB,
  "closed_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_table_sessions" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_tables" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "area_id" TEXT,
  "table_code" TEXT,
  "seats" INTEGER,
  "shape" TEXT,
  "status" TEXT,
  "sort_order" INTEGER,
  "table_number" INTEGER,
  "data" JSONB,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_tables" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_tax_audit_log" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "actor" TEXT,
  "action" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_tax_audit_log" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_tax_configurations" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "data" JSONB,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_tax_configurations" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_tenants" (
  "id" TEXT NOT NULL,
  "name" TEXT,
  "created_at" TIMESTAMPTZ,
  "legal_name" TEXT,
  "profile_version" INTEGER,
  "data" JSONB,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_tenants" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_local_tickets" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "order_id" TEXT,
  "station" TEXT,
  "payload" JSONB,
  "status" TEXT,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_local_tickets" ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public."anchor_print_jobs" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT,
  "idempotency_key" TEXT,
  "document_type" TEXT,
  "destination" TEXT,
  "payload" JSONB,
  "status" TEXT,
  "attempts" INTEGER,
  "last_error" TEXT,
  "created_at" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ,
  PRIMARY KEY ("id")
);
ALTER TABLE public."anchor_print_jobs" ENABLE ROW LEVEL SECURITY;

-- Optional: Read-only role for your future MCP reporting server:
-- CREATE ROLE anchor_mcp_ro WITH LOGIN PASSWORD 'CHANGE_ME_STRONG_PASSWORD';
-- GRANT USAGE ON SCHEMA public TO anchor_mcp_ro;
-- GRANT SELECT ON ALL TABLES IN SCHEMA public TO anchor_mcp_ro;
-- ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anchor_mcp_ro;
