/**
 * Anchor LAN — Prepare for Go-Live (Reset Local Test Transactions)
 *
 * Preserves all master/configuration tables (tenants, staff, roles, dining areas,
 * tables, menu, tax config, inventory, recipes, suppliers, printers, devices,
 * system_config) while clearing operational/test transactions in FK-safe order.
 *
 * Usage:
 *   node --env-file=server/.env server/ops/reset-test-transactions.mjs           # Dry-run (read-only)
 *   node --env-file=server/.env server/ops/reset-test-transactions.mjs --confirm # Execute reset
 */
import { loadConfig } from "../src/config.mjs";
import { createDatabase } from "../src/database.mjs";

export const TRANSACTION_TABLES_DELETE_ORDER = [
  "anchor_local_print_jobs",
  "anchor_local_payments",
  "anchor_local_invoices",
  "anchor_local_invoice_corrections",
  "anchor_local_commercial_waivers",
  "anchor_local_bill_revisions",
  "anchor_local_invoice_sequences",
  "anchor_local_register_transactions",
  "anchor_local_cash_registers",
  "anchor_local_shift_registers",
  "anchor_local_prepared_item_holds",
  "anchor_local_cancellation_requests",
  "anchor_local_session_audit_logs",
  "anchor_local_tickets",
  "anchor_local_orders",
  "anchor_local_table_sessions",
  "anchor_local_attendance",
  "anchor_local_stock_transactions",
  "anchor_local_stock_operations",
  "anchor_local_purchase_orders",
  "anchor_local_goods_receipt_notes",
  "anchor_local_operational_records",
  "anchor_local_sessions",
  "anchor_audit_events"
];

export const PRESERVED_MASTER_TABLES = [
  "anchor_local_tenants",
  "anchor_local_roles",
  "anchor_local_staff",
  "anchor_local_dining_areas",
  "anchor_local_tables",
  "anchor_local_menu_items",
  "anchor_local_tax_configurations",
  "anchor_local_inventory",
  "anchor_local_recipes",
  "anchor_local_recipe_ingredients",
  "anchor_local_inventory_categories",
  "anchor_local_inventory_uoms",
  "anchor_local_storage_locations",
  "anchor_local_suppliers",
  "anchor_local_printers",
  "anchor_local_devices",
  "anchor_local_system_config",
  "anchor_local_disposition_policies",
  "anchor_local_offers"
];

async function countRows(client, table) {
  const res = await client.query(`SELECT COUNT(*)::int AS c FROM ${table}`);
  return res.rows[0].c;
}

async function main() {
  const confirm = process.argv.includes("--confirm");
  const cfg = loadConfig();
  const db = createDatabase(cfg.databaseUrl);

  try {
    const preservedCounts = {};
    for (const tbl of PRESERVED_MASTER_TABLES) {
      preservedCounts[tbl] = await countRows(db, tbl);
    }

    const txCounts = {};
    for (const tbl of TRANSACTION_TABLES_DELETE_ORDER) {
      txCounts[tbl] = await countRows(db, tbl);
    }

    console.log("=== PRESERVED MASTER / CONFIG TABLES (UNTOUCHED) ===");
    console.table(preservedCounts);
    console.log("=== OPERATIONAL / TEST TRANSACTION TABLES ===");
    console.table(txCounts);

    if (!confirm) {
      console.log("\nDry-run only — NO rows were deleted. Take a backup with server/ops/backup-postgres.ps1, then pass --confirm to reset.");
      return;
    }

    const deletedCounts = {};
    await db.transaction(async (client) => {
      for (const tbl of TRANSACTION_TABLES_DELETE_ORDER) {
        const res = await client.query(`DELETE FROM ${tbl}`);
        deletedCounts[tbl] = res.rowCount || 0;
      }
    });

    console.log("\n=== GO-LIVE RESET COMPLETE (DELETED COUNTS) ===");
    console.table(deletedCounts);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error("[reset-test-transactions] Failed:", err);
  process.exit(1);
});
