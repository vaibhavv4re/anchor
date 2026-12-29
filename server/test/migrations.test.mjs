import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ORDERED_FILE_MIGRATIONS, runMigrationsWithClient } from "../src/database.mjs";

test("all ordered Phase 1 SQL migrations exist and define expected domain tables", () => {
  assert.deepEqual(ORDERED_FILE_MIGRATIONS, [
    "002_local_restaurant",
    "003_order_idempotency",
    "004_menu_variants_and_tax",
    "005_billing_and_cashier",
    "006_inventory_recipes_purchasing",
    "007_text_domain_ids",
    "008_printing_and_routing",
    "009_domain_parity_tables",
    "010_sync_state",
    "011_print_agent_devices",
    "012_transaction_integrity",
    "013_settlement_fingerprint",
    "014_settlement_round_off",
    "015_inventory_integrity",
    "016_printing_reliability",
    "017_realtime_and_sync_outbox",
    "018_backfill_legacy_stock_operations",
    "019_create_offers",
    "020_lan_pagination_indexes",
    "021_retail_invoice_bill_class",
    "022_standardize_kingfisher_can_uom"
  ]);

  const m004 = readFileSync(new URL("../src/migrations/004_menu_variants_and_tax.sql", import.meta.url), "utf8");
  const m005 = readFileSync(new URL("../src/migrations/005_billing_and_cashier.sql", import.meta.url), "utf8");
  const m006 = readFileSync(new URL("../src/migrations/006_inventory_recipes_purchasing.sql", import.meta.url), "utf8");
  const m019 = readFileSync(new URL("../src/migrations/019_create_offers.sql", import.meta.url), "utf8");
  const m020 = readFileSync(new URL("../src/migrations/020_lan_pagination_indexes.sql", import.meta.url), "utf8");
  const m021 = readFileSync(new URL("../src/migrations/021_retail_invoice_bill_class.sql", import.meta.url), "utf8");

  for (const tbl of ["anchor_local_roles", "anchor_local_devices", "anchor_local_tax_configurations", "anchor_local_tax_audit_log"]) {
    assert.match(m004, new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`));
  }
  assert.match(m004, /selling_price_ac/);
  assert.match(m004, /selling_price_non_ac/);
  assert.match(m004, /pricing_mode/);

  for (const tbl of [
    "anchor_local_bill_revisions", "anchor_local_invoice_sequences", "anchor_local_invoices",
    "anchor_local_payments", "anchor_local_cash_registers", "anchor_local_register_transactions",
    "anchor_local_session_audit_logs", "anchor_local_cancellation_requests",
    "anchor_local_prepared_item_holds", "anchor_local_disposition_policies"
  ]) {
    assert.match(m005, new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`));
  }

  for (const tbl of [
    "anchor_local_inventory_categories", "anchor_local_inventory_uoms",
    "anchor_local_storage_locations", "anchor_local_suppliers", "anchor_local_inventory",
    "anchor_local_recipes", "anchor_local_recipe_ingredients",
    "anchor_local_stock_balances", "anchor_local_stock_operations", "anchor_local_stock_transactions",
    "anchor_local_purchase_orders", "anchor_local_goods_receipt_notes"
  ]) {
    assert.match(m006, new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`));
  }

  assert.match(m019, /CREATE TABLE IF NOT EXISTS anchor_local_offers\b/);
  assert.match(m019, /trg_anchor_sync_outbox ON anchor_local_offers/);
  assert.ok(m021.includes("DROP CONSTRAINT IF EXISTS anchor_local_invoices_bill_class_check"));
  assert.ok(m021.includes("CHECK (bill_class IN ('FOOD', 'BAR', 'COMBINED', 'RETAIL'))"));

  for (const table of ["anchor_local_orders", "anchor_local_tickets", "anchor_local_bill_revisions", "anchor_local_payments", "anchor_local_invoices", "anchor_local_operational_records", "anchor_local_table_sessions", "anchor_local_menu_items", "anchor_local_cash_registers", "anchor_local_register_transactions", "anchor_local_session_audit_logs"]) {
    assert.match(m020, new RegExp(`ON\\s+${table}\\b`));
  }
});

test("runMigrationsWithClient applies 001..022 in order and skips already applied versions", async () => {
  const applied = new Set();
  const executedVersions = [];
  const client = {
    async query(sql, values) {
      if (sql.includes("SELECT 1 FROM anchor_schema_migrations")) {
        return { rowCount: applied.has(values[0]) ? 1 : 0, rows: [] };
      }
      if (sql.includes("INSERT INTO anchor_schema_migrations")) {
        applied.add(values[0]);
        executedVersions.push(values[0]);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }
  };

  await runMigrationsWithClient(client);
  assert.deepEqual(executedVersions, [
    "001_local_platform",
    "002_local_restaurant",
    "003_order_idempotency",
    "004_menu_variants_and_tax",
    "005_billing_and_cashier",
    "006_inventory_recipes_purchasing",
    "007_text_domain_ids",
    "008_printing_and_routing",
    "009_domain_parity_tables",
    "010_sync_state",
    "011_print_agent_devices",
    "012_transaction_integrity",
    "013_settlement_fingerprint",
    "014_settlement_round_off",
    "015_inventory_integrity",
    "016_printing_reliability",
    "017_realtime_and_sync_outbox",
    "018_backfill_legacy_stock_operations",
    "019_create_offers",
    "020_lan_pagination_indexes",
    "021_retail_invoice_bill_class",
    "022_standardize_kingfisher_can_uom"
  ]);

  // Second run is a no-op
  executedVersions.length = 0;
  await runMigrationsWithClient(client);
  assert.deepEqual(executedVersions, []);
});
