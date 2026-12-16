import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";

test("integration (Releases 1-4): RBAC -> Print Agent -> Order+KOT/BOT -> Inventory+Reversal -> Settlement+RoundOff+Receipt -> Reconciliation", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const db = createDatabase(dbUrl);
  let pgAvailable = false;
  try {
    pgAvailable = await db.ping();
  } catch {
    pgAvailable = false;
  }
  if (!pgAvailable) {
    await db.close();
    t.skip("Local PostgreSQL not reachable");
    return;
  }

  await db.migrate();
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `tenant_int14_${suffix}`;
  const mgrId = `mgr_int14_${suffix}`;
  const waiterId = `wait_int14_${suffix}`;
  const cashierId = `cash_int14_${suffix}`;
  const areaId = `area_int14_${suffix}`;
  const tableId = `tbl_int14_${suffix}`;
  const regId = `reg_int14_${suffix}`;

  const mgrTok = issueToken();
  const waiterTok = issueToken();
  const cashierTok = issueToken();

  t.after(async () => {
    try {
      await db.query("DELETE FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_print_jobs WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_printers WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_device_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_print_agents WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_register_transactions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_cash_registers WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_payment_allocations WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_payments WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_invoices WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_settlements WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_bill_revisions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_transactions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_operations WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_balances WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_recipe_ingredients WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_recipes WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tickets WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_orders WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_table_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tables WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_dining_areas WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_menu_items WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_inventory WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_invoice_sequences WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_staff WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tenants WHERE id=$1", [tenantId]);
    } finally {
      await db.close();
    }
  });

  // Seed tenant, staff, dining table, open register, inventory, recipe, and menu
  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Int14', 'Int14 LLP')", [tenantId]);
  await db.query(
    `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status)
     VALUES ($1, $2, 'Mgr', 'role-manager', 'admin', 'scrypt$00$00', 'ACTIVE'),
            ($3, $2, 'Waiter', 'role-waiter', 'floor', 'scrypt$00$00', 'ACTIVE'),
            ($4, $2, 'Cashier', 'role-cashier', 'cashier', 'scrypt$00$00', 'ACTIVE')`,
    [mgrId, tenantId, waiterId, cashierId]
  );
  await db.query(
    `INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours'),
            ($5, $2, $6, $7, NOW() + INTERVAL '2 hours'),
            ($8, $2, $9, $10, NOW() + INTERVAL '2 hours')`,
    [randomUUID(), tenantId, mgrId, mgrTok.hash, randomUUID(), waiterId, waiterTok.hash, randomUUID(), cashierId, cashierTok.hash]
  );
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'MAIN', 'Main', 'DINING')", [areaId, tenantId]);
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-77', 77)", [tableId, tenantId, areaId]);
  await db.query(
    `INSERT INTO anchor_local_cash_registers (id, tenant_id, register_id, business_unit, status, operator_name, opening_balance, cash_in, expected_closing)
     VALUES ($1, $2, 'REG-INT14', 'RESTAURANT', 'OPEN', 'Cashier', 500, 0, 500)`,
    [regId, tenantId]
  );
  await db.query(
    `INSERT INTO anchor_local_inventory (uuid, tenant_id, item_code, item_name, item_type, base_uom, negative_stock_policy)
     VALUES ($1, $2, 'RAW-PANEER', 'Paneer', 'RAW_MATERIAL', 'KG', 'BLOCK'),
            ($3, $2, 'BAR0101', 'Single Malt', 'LIQUOR', 'LTR', 'BLOCK')`,
    [`inv1_${suffix}`, tenantId, `inv2_${suffix}`]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_operations (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, occurred_at, performed_by)
     VALUES ($1, $2, $3, 'OPENING_BALANCE', 'POSTED', 'OPENING', 'INIT', NOW(), $4)`,
    [`op_i_${suffix}`, tenantId, `init_${suffix}`, mgrId]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_transactions (id, tenant_id, operation_id, transaction_type, status, item_code, item_name, location_code, quantity, uom, reference_type, reference_id, unit_cost, total_cost, performed_by, occurred_at)
     VALUES ($1, $2, $3, 'OPENING_BALANCE', 'POSTED', 'RAW-PANEER', 'Paneer', 'LOC-KITCHEN', 5.0000, 'KG', 'OPENING', 'INIT', 0, 0, $4, NOW()),
            ($5, $2, $3, 'OPENING_BALANCE', 'POSTED', 'BAR0101', 'Single Malt', 'LOC-BAR', 2.0000, 'LTR', 'OPENING', 'INIT', 0, 0, $4, NOW())`,
    [`tx1_${suffix}`, tenantId, `init_${suffix}`, mgrId, `tx2_${suffix}`]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_balances (id, tenant_id, location_code, item_code, quantity)
     VALUES ($1, $2, 'LOC-KITCHEN', 'RAW-PANEER', 5.0000),
            ($3, $2, 'LOC-BAR', 'BAR0101', 2.0000)`,
    [`sb1_${suffix}`, tenantId, `sb2_${suffix}`]
  );

  const recId = `rec_${suffix}`;
  const foodMenuId = `mf_${suffix}`;
  await db.query(
    "INSERT INTO anchor_local_recipes (id, tenant_id, recipe_code, recipe_name, menu_item_id, status) VALUES ($1, $2, $3, 'Paneer Tikka', $4, 'APPROVED')",
    [recId, tenantId, `REC-${suffix}`, foodMenuId]
  );
  await db.query(
    "INSERT INTO anchor_local_recipe_ingredients (id, recipe_id, tenant_id, inventory_item_code, inventory_item_name, quantity, uom) VALUES ($1, $2, $3, 'RAW-PANEER', 'Paneer', 0.25, 'KG')",
    [`ri_${suffix}`, recId, tenantId]
  );
  await db.query(
    `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, variants, linked_inventory_sku, consumption_mode, recipe_id, tax_profile, routing)
     VALUES ($1, $2, 'FOOD-77', 'Paneer Tikka', 'STARTERS', 250.25, '[]'::jsonb, NULL, 'RECIPE', $3, 'GST_5', 'KITCHEN_LINE'),
            ($4, $2, 'BAR-77', 'Single Malt 60ml', 'SINGLE MALT', 500, $5::jsonb, 'BAR0101', 'POUR', NULL, 'LIQUOR_VAT', 'BAR')`,
    [foodMenuId, tenantId, recId, `mb_${suffix}`, JSON.stringify([{ id: "v60", name: "60 ml", servingSize: 60, servingUnit: "ML" }])]
  );

  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const mgrH = { Authorization: `Bearer ${mgrTok.token}`, "Content-Type": "application/json" };
  const waitH = { Authorization: `Bearer ${waiterTok.token}`, "Content-Type": "application/json" };
  const cashH = { Authorization: `Bearer ${cashierTok.token}`, "Content-Type": "application/json" };

  // 1. Release 1 RBAC checks
  assert.equal((await fetch(`${baseUrl}/api/collections/stock_adjustments`, { method: "POST", headers: waitH, body: JSON.stringify({ id: "x" }) })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/inventory/reconciliation`, { headers: waitH })).status, 403);

  // Register & auth unified print agent (POS-PC) + configure Kitchen, Bar, Cashier printers
  const regDev = await (await fetch(`${baseUrl}/api/print-agents/register`, {
    method: "POST", headers: mgrH, body: JSON.stringify({ deviceId: `dev_pos_${suffix}`, agentId: "POS-PC" })
  })).json();
  const agentAuth = await (await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: `dev_pos_${suffix}`, deviceSecret: regDev.deviceSecret })
  })).json();
  const agentH = { Authorization: `Bearer ${agentAuth.token}`, "Content-Type": "application/json" };
  assert.equal((await fetch(`${baseUrl}/api/reports/cashier`, { headers: agentH })).status, 403);
  await fetch(`${baseUrl}/api/print-agents/heartbeat`, { method: "POST", headers: agentH, body: JSON.stringify({ printers: ["EPSON-POS"] }) });

  for (const st of ["KITCHEN", "BAR", "CASHIER"]) {
    await fetch(`${baseUrl}/api/printers`, {
      method: "POST", headers: mgrH, body: JSON.stringify({ name: `${st} Prt`, station: st, transport: "WINDOWS_SPOOLER", target: "EPSON-POS", agentId: "POS-PC", autoPrint: true })
    });
  }

  // 2. Seat table & place combined Food+Bar order -> KOT + BOT queued
  const sessRes = await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: waitH, body: JSON.stringify({ tableId }) })).json();
  const sessionId = sessRes.session.id;

  const ordRes = await (await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: waitH,
    body: JSON.stringify({
      sessionId,
      idempotencyKey: `ord_int14_${suffix}`,
      items: [{ itemCode: "FOOD-77", quantity: 1 }, { itemCode: "BAR-77", variantId: "v60", quantity: 1 }]
    })
  })).json();
  const kot = ordRes.order.tickets.find((tk) => tk.station === "KITCHEN");
  const bot = ordRes.order.tickets.find((tk) => tk.station === "BAR");

  // Agent claims & SPOOLER_ACCEPTED acks KOT + BOT
  const claimed = await (await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: agentH })).json();
  assert.equal(claimed.jobs.length, 2);
  for (const j of claimed.jobs) {
    assert.equal((await fetch(`${baseUrl}/api/print-jobs/${j.id}/ack`, { method: "POST", headers: agentH, body: JSON.stringify({ status: "SPOOLER_ACCEPTED" }) })).status, 200);
  }

  // 3. Release 3: Kitchen READY -> deducts 0.25 KG Paneer; Bar READY -> deducts 0.06 LTR Malt; then cancel Kitchen -> reverses 0.25 KG Paneer
  for (const tkId of [kot.id, bot.id]) {
    await fetch(`${baseUrl}/api/production/tickets/${tkId}/state`, { method: "POST", headers: mgrH, body: JSON.stringify({ status: "PREPARING" }) });
    await fetch(`${baseUrl}/api/production/tickets/${tkId}/state`, { method: "POST", headers: mgrH, body: JSON.stringify({ status: "READY" }) });
  }
  await fetch(`${baseUrl}/api/tickets/${kot.id}`, { method: "PATCH", headers: mgrH, body: JSON.stringify({ status: "CANCELLED", reason: "RETURNED" }) });

  const panBal = await db.query("SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='RAW-PANEER'", [tenantId]);
  const barBal = await db.query("SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101'", [tenantId]);
  assert.equal(Number(panBal.rows[0].quantity), 5.0);
  assert.equal(Number(barBal.rows[0].quantity), 1.94);

  // Place a fresh Food item so session settles as combined Food+Bar
  const ord2 = await (await fetch(`${baseUrl}/api/orders`, {
    method: "POST", headers: waitH, body: JSON.stringify({ sessionId, idempotencyKey: `ord2_int14_${suffix}`, items: [{ itemCode: "FOOD-77", quantity: 1 }] })
  })).json();
  await fetch(`${baseUrl}/api/production/tickets/${ord2.order.tickets[0].id}/state`, { method: "POST", headers: mgrH, body: JSON.stringify({ status: "PREPARING" }) });
  await fetch(`${baseUrl}/api/production/tickets/${ord2.order.tickets[0].id}/state`, { method: "POST", headers: mgrH, body: JSON.stringify({ status: "READY" }) });

  // 4. Release 2 + Release 4: Settle combined Food+Bar bill with ceiling round-off, closeSession=true, & auto Cashier receipt
  const prev = await (await fetch(`${baseUrl}/api/sessions/${sessionId}/bill?serviceCharge=true`, { headers: cashH })).json();
  const payable = Number(prev.taxResult.grandTotalPayable);
  const settleRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/settle`, {
    method: "POST",
    headers: cashH,
    body: JSON.stringify({ idempotencyKey: `set_int14_${suffix}`, closeSession: true, entries: [{ paymentMethod: "CASH", amount: payable }] })
  });
  assert.equal(settleRes.status, 201);
  const settled = await settleRes.json();
  assert.equal(settled.invoices.length, 2);
  assert.equal(settled.session.status, "CLOSED");
  assert.equal(settled.receiptPrint.fallbackToBrowser, false);
  assert.equal(settled.receiptPrint.jobs.length, 1);

  // Cashier agent claims & acks receipt job
  const rcptClaim = await (await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: agentH })).json();
  assert.ok(rcptClaim.jobs.some((j) => j.document_type === "BILL"));

  // 5. Verify both Inventory Reconciliation & Cashier Report reconcile cleanly
  const invRec = await (await fetch(`${baseUrl}/api/inventory/reconciliation`, { headers: mgrH })).json();
  assert.equal(invRec.reconciled, true);
  assert.equal(invRec.ledgerVsBalanceMismatches.length, 0);

  const cashRep = await (await fetch(`${baseUrl}/api/reports/cashier`, { headers: cashH })).json();
  assert.equal(Number(cashRep.roundingSummary.total_payable), payable);
});
