import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";
import { postStockOperation } from "../src/services/inventoryService.mjs";

test("real PostgreSQL: Release 3 inventory integrity (idempotency, concurrency, cancellation reversal, exceptions, wastage, negative-stock BLOCK, reconciliation)", async (t) => {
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
  const tenantId = `tenant_rel3_${suffix}`;
  const mgrId = `mgr_rel3_${suffix}`;
  const areaId = `area_rel3_${suffix}`;
  const tableId = `tbl_rel3_${suffix}`;
  const sessId = `sess_rel3_${suffix}`;
  const issued = issueToken();

  t.after(async () => {
    try {
      await db.query("DELETE FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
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
      await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_staff WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tenants WHERE id=$1", [tenantId]);
    } finally {
      await db.close();
    }
  });

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Rel3 Test', 'Rel3 Test LLP')", [tenantId]);
  await db.query(
    "INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1, $2, 'Manager Rel3', 'role-manager', 'admin', 'scrypt$00$00', 'ACTIVE')",
    [mgrId, tenantId]
  );
  await db.query(
    "INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours')",
    [randomUUID(), tenantId, mgrId, issued.hash]
  );
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'MAIN', 'Main', 'DINING')", [areaId, tenantId]);
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-31', 31)", [tableId, tenantId, areaId]);
  await db.query(
    "INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, 'T-31', 31, 'OCCUPIED', 'UNBILLED', $4)",
    [sessId, tenantId, tableId, mgrId]
  );

  // Inventory SKUs: BAR0101 (ALLOW_WITH_ALERT, 1.000 LTR) & BAR_BLOCK (BLOCK, 0.060 LTR = 1x 60ml pour)
  await db.query(
    `INSERT INTO anchor_local_inventory (uuid, tenant_id, item_code, item_name, item_type, base_uom, negative_stock_policy)
     VALUES ($1, $2, 'BAR0101', 'Glenfiddich 12 Yr', 'LIQUOR', 'LTR', 'ALLOW_WITH_ALERT'),
            ($3, $2, 'BAR0102', 'Limited Reserve Malt', 'LIQUOR', 'LTR', 'BLOCK')`,
    [`inv1_${suffix}`, tenantId, `inv2_${suffix}`]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_operations (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, occurred_at, performed_by)
     VALUES ($1, $2, $3, 'OPENING_BALANCE', 'POSTED', 'OPENING', 'INIT', NOW(), $4)`,
    [`op_init_${suffix}`, tenantId, `init_${suffix}`, mgrId]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_transactions (id, tenant_id, operation_id, transaction_type, status, item_code, item_name, location_code, quantity, uom, reference_type, reference_id, unit_cost, total_cost, performed_by, occurred_at)
     VALUES ($1, $2, $3, 'OPENING_BALANCE', 'POSTED', 'BAR0101', 'Glenfiddich 12 Yr', 'LOC-BAR', 1.0000, 'LTR', 'OPENING', 'INIT', 0, 0, $4, NOW()),
            ($5, $2, $3, 'OPENING_BALANCE', 'POSTED', 'BAR0102', 'Limited Reserve Malt', 'LOC-BAR', 0.0600, 'LTR', 'OPENING', 'INIT', 0, 0, $4, NOW())`,
    [`tx_i1_${suffix}`, tenantId, `init_${suffix}`, mgrId, `tx_i2_${suffix}`]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_balances (id, tenant_id, location_code, item_code, quantity)
     VALUES ($1, $2, 'LOC-BAR', 'BAR0101', 1.0000),
            ($3, $2, 'LOC-BAR', 'BAR0102', 0.0600)`,
    [`sb1_${suffix}`, tenantId, `sb2_${suffix}`]
  );

  // Menu items: RC-BAR-121 (60ml pour -> BAR0101), RC-BAR-LIM (60ml pour -> BAR0102), RC-BAR-COCKTAIL (no recipe -> EXCEPTION)
  await db.query(
    `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, variants, linked_inventory_sku, consumption_mode, routing)
     VALUES ($1, $2, 'RC-BAR-121', 'Glenfiddich 12 Yr', 'SINGLE MALT', 500, $3::jsonb, 'BAR0101', 'POUR', 'BAR'),
            ($4, $2, 'RC-BAR-LIM', 'Limited Malt', 'SINGLE MALT', 900, $3::jsonb, 'BAR0102', 'POUR', 'BAR'),
            ($5, $2, 'RC-BAR-CK', 'Old Fashioned', 'COCKTAILS', 450, '[]'::jsonb, NULL, 'RECIPE', 'BAR')`,
    [
      `mi1_${suffix}`, tenantId,
      JSON.stringify([{ id: "v60", name: "60 ml", servingSize: 60, servingUnit: "ML" }]),
      `mi2_${suffix}`, `mi3_${suffix}`
    ]
  );

  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" };

  // Helper to seed order + ticket
  async function seedOrderTicket(tag, itemCode, itemName, variantId = "v60", variantName = "60 ml") {
    const ordId = `ord_${tag}_${suffix}`;
    const tktId = `tkt_${tag}_${suffix}`;
    const lineId = `li_${tag}_${suffix}`;
    const items = [{ id: lineId, itemCode, itemName, variantId, variantName, quantity: 1 }];
    await db.query(
      "INSERT INTO anchor_local_orders (id, tenant_id, session_id, idempotency_key, order_number, order_status, subtotal, payload) VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', 500, $6::jsonb)",
      [ordId, tenantId, sessId, `ik_${tag}_${suffix}`, `ORD-${tag}`, JSON.stringify({ items })]
    );
    await db.query(
      "INSERT INTO anchor_local_tickets (id, tenant_id, order_id, station, status, payload) VALUES ($1, $2, $3, 'BAR', 'PREPARING', $4::jsonb)",
      [tktId, tenantId, ordId, JSON.stringify({ id: tktId, items })]
    );
    return { ordId, tktId, lineId };
  }

  // 1 & 2. Concurrent READY + repeated READY must deduct exactly once (0.0600 LTR)
  const o1 = await seedOrderTicket("c1", "RC-BAR-121", "Glenfiddich 12 Yr (60 ml)");
  const [rA, rB] = await Promise.all([
    fetch(`${baseUrl}/api/production/tickets/${o1.tktId}/state`, { method: "POST", headers, body: JSON.stringify({ status: "READY" }) }),
    fetch(`${baseUrl}/api/production/tickets/${o1.tktId}/state`, { method: "POST", headers, body: JSON.stringify({ status: "READY" }) })
  ]);
  assert.ok([200].includes(rA.status) && [200].includes(rB.status));
  const rC = await fetch(`${baseUrl}/api/tickets/${o1.tktId}`, { method: "PATCH", headers, body: JSON.stringify({ status: "READY" }) });
  assert.equal(rC.status, 200);

  const balAfter1 = await db.query("SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'", [tenantId]);
  assert.equal(Number(balAfter1.rows[0].quantity), 0.94);

  // 3. Cancellation BEFORE preparation (QUEUED -> CANCELLED) creates 0 deductions
  const oPre = await seedOrderTicket("pre", "RC-BAR-121", "Glenfiddich 12 Yr (60 ml)");
  await db.query("UPDATE anchor_local_tickets SET status='QUEUED' WHERE id=$1", [oPre.tktId]);
  const preCancelRes = await fetch(`${baseUrl}/api/tickets/${oPre.tktId}`, { method: "PATCH", headers, body: JSON.stringify({ status: "CANCELLED", reason: "GUEST_CHANGED_MIND" }) });
  assert.equal(preCancelRes.status, 200);
  const preOps = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_operations WHERE tenant_id=$1 AND reference_id=$2", [tenantId, oPre.ordId]);
  assert.equal(preOps.rows[0].cnt, 0);

  // 4. Cancellation AFTER preparation (READY -> CANCELLED) creates compensating reversal and restores 1.0000 LTR; repeat does not reverse twice
  const postCancelRes = await fetch(`${baseUrl}/api/tickets/${o1.tktId}`, { method: "PATCH", headers, body: JSON.stringify({ status: "CANCELLED", reason: "SPILLED_AT_PASS" }) });
  assert.equal(postCancelRes.status, 200);
  // Also call PATCH /api/orders/:id CANCELLED (repeated cancellation must be idempotent)
  const ordCancelAgain = await fetch(`${baseUrl}/api/orders/${o1.ordId}`, { method: "PATCH", headers, body: JSON.stringify({ orderStatus: "CANCELLED", reason: "REPEAT" }) });
  assert.equal(ordCancelAgain.status, 200);

  const balRestored = await db.query("SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'", [tenantId]);
  assert.equal(Number(balRestored.rows[0].quantity), 1.0);
  const revOpsCount = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_type='CONSUMPTION_REVERSAL' AND reference_id=$2", [tenantId, o1.ordId]);
  assert.equal(revOpsCount.rows[0].cnt, 1);

  // 5. Missing recipe -> visible EXCEPTION, then manager waiver -> WAIVED_WITH_APPROVAL
  const oCk = await seedOrderTicket("ck", "RC-BAR-CK", "Old Fashioned", null, null);
  const ckReady = await fetch(`${baseUrl}/api/production/tickets/${oCk.tktId}/state`, { method: "POST", headers, body: JSON.stringify({ status: "READY" }) });
  assert.equal(ckReady.status, 200);

  const excListRes = await fetch(`${baseUrl}/api/inventory/exceptions`, { headers });
  assert.equal(excListRes.status, 200);
  const excBody = await excListRes.json();
  assert.equal(excBody.exceptions.length, 1);
  assert.equal(excBody.exceptions[0].status, "EXCEPTION");
  const excOpId = excBody.exceptions[0].operation_id;

  const waiveRes = await fetch(`${baseUrl}/api/inventory/exceptions/${excOpId}/waive`, {
    method: "POST",
    headers,
    body: JSON.stringify({ reason: "CUSTOM_OFF_MENU_POUR", notes: "Approved by manager" })
  });
  assert.equal(waiveRes.status, 200);
  const waiveBody = await waiveRes.json();
  assert.equal(waiveBody.status, "WAIVED_WITH_APPROVAL");

  // 7. Crash during stock posting rolls back ledger & balance atomically
  await assert.rejects(
    () => db.transaction(async (client) => {
      await postStockOperation(client, {
        tenantId,
        operationId: `crash_${suffix}`,
        operationType: "WASTAGE",
        referenceType: "WASTAGE",
        referenceId: "crash",
        actorId: mgrId,
        movements: [{ itemCode: "BAR0101", itemName: "Glenfiddich 12 Yr", locationCode: "LOC-BAR", quantity: -0.5, uom: "LTR" }]
      });
      throw new Error("SIMULATED_CRASH_AFTER_POST");
    }),
    /SIMULATED_CRASH_AFTER_POST/
  );
  const balAfterCrash = await db.query("SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'", [tenantId]);
  assert.equal(Number(balAfterCrash.rows[0].quantity), 1.0);

  // 8. Negative-stock BLOCK policy enforced atomically under concurrency (0.0600 LTR = 1 pour available, 2 simultaneous orders)
  const oLim1 = await seedOrderTicket("lim1", "RC-BAR-LIM", "Limited Malt (60 ml)");
  const oLim2 = await seedOrderTicket("lim2", "RC-BAR-LIM", "Limited Malt (60 ml)");
  const [limR1, limR2] = await Promise.all([
    fetch(`${baseUrl}/api/production/tickets/${oLim1.tktId}/state`, { method: "POST", headers, body: JSON.stringify({ status: "READY" }) }),
    fetch(`${baseUrl}/api/production/tickets/${oLim2.tktId}/state`, { method: "POST", headers, body: JSON.stringify({ status: "READY" }) })
  ]);
  assert.deepEqual([limR1.status, limR2.status].sort((a, b) => a - b), [200, 409]);
  const limBal = await db.query("SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0102' AND location_code='LOC-BAR'", [tenantId]);
  assert.equal(Number(limBal.rows[0].quantity), 0);

  // 9. Explicit wastage + full reconciliation report
  const wastRes = await fetch(`${baseUrl}/api/inventory/wastage`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      itemCode: "BAR0101",
      locationCode: "LOC-BAR",
      quantity: 0.1,
      uom: "LTR",
      reason: "Broken bottle at bar",
      idempotencyKey: `w1_${suffix}`
    })
  });
  assert.equal(wastRes.status, 201);

  const recRes = await fetch(`${baseUrl}/api/inventory/reconciliation`, { headers });
  assert.equal(recRes.status, 200);
  const recBody = await recRes.json();
  assert.equal(recBody.ledgerVsBalanceMismatches.length, 0);
  assert.equal(recBody.unresolvedExceptions.length, 0);
  assert.equal(recBody.reconciled, true);
  assert.equal(recBody.operationStatusCounts.WAIVED_WITH_APPROVAL, 1);
  assert.equal(recBody.operationStatusCounts.REVERSED, 1);

  // 10. Idempotency payload fingerprinting & concurrent identical retries
  const wastIdemKey = `w_conc_${suffix}`;
  const wastPayload = {
    itemCode: "BAR0101",
    locationCode: "LOC-BAR",
    quantity: 0.05,
    uom: "LTR",
    reason: "Spill during pour",
    idempotencyKey: wastIdemKey
  };
  const [wc1, wc2] = await Promise.all([
    fetch(`${baseUrl}/api/inventory/wastage`, { method: "POST", headers, body: JSON.stringify(wastPayload) }),
    fetch(`${baseUrl}/api/inventory/wastage`, { method: "POST", headers, body: JSON.stringify(wastPayload) })
  ]);
  assert.deepEqual([wc1.status, wc2.status].sort((a, b) => a - b), [200, 201]);

  // Same operation ID + identical payload -> returns original status & transactionCount
  const sameReplay = await fetch(`${baseUrl}/api/inventory/wastage`, { method: "POST", headers, body: JSON.stringify(wastPayload) });
  assert.equal(sameReplay.status, 200);
  const sameBody = await sameReplay.json();
  assert.equal(sameBody.duplicate, true);
  assert.equal(sameBody.status, "POSTED");
  assert.equal(sameBody.transactionCount, 1);

  // Same operation ID + changed quantity -> 409 IDEMPOTENCY_KEY_REUSED
  const changedQtyRes = await fetch(`${baseUrl}/api/inventory/wastage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...wastPayload, quantity: 0.2 })
  });
  assert.equal(changedQtyRes.status, 409);
  assert.equal((await changedQtyRes.json()).error, "IDEMPOTENCY_KEY_REUSED");

  // Same operation ID + changed item or location -> 409 IDEMPOTENCY_KEY_REUSED
  const changedItemRes = await fetch(`${baseUrl}/api/inventory/wastage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...wastPayload, itemCode: "BAR0102" })
  });
  assert.equal(changedItemRes.status, 409);
  assert.equal((await changedItemRes.json()).error, "IDEMPOTENCY_KEY_REUSED");

  const changedLocRes = await fetch(`${baseUrl}/api/inventory/wastage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...wastPayload, locationCode: "LOC-KITCHEN" })
  });
  assert.equal(changedLocRes.status, 409);
  assert.equal((await changedLocRes.json()).error, "IDEMPOTENCY_KEY_REUSED");

  // 11. ALLOW_WITH_ALERT negative stock succeeds AND records NEGATIVE_STOCK_ALERT audit event
  const negRes = await fetch(`${baseUrl}/api/inventory/wastage`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      itemCode: "BAR0101",
      locationCode: "LOC-BAR",
      quantity: 2.0,
      uom: "LTR",
      reason: "Push below zero under ALLOW_WITH_ALERT",
      idempotencyKey: `w_neg_${suffix}`
    })
  });
  assert.equal(negRes.status, 201);
  const negAudit = await db.query(
    "SELECT action, entity_id, details FROM anchor_audit_events WHERE tenant_id=$1 AND action='NEGATIVE_STOCK_ALERT' ORDER BY id DESC LIMIT 1",
    [tenantId]
  );
  assert.equal(negAudit.rowCount, 1);
  assert.equal(negAudit.rows[0].entity_id, "BAR0101@LOC-BAR");
  assert.ok(Number(negAudit.rows[0].details.resultingQuantity) < 0);
  assert.ok(negAudit.rows[0].details.operationId);

  // 12. Audit failure on NEGATIVE_STOCK_ALERT rolls back the entire movement
  const balBeforeAuditFail = await db.query(
    "SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'",
    [tenantId]
  );
  await assert.rejects(
    () => db.transaction(async (client) => {
      const wrappedClient = {
        query: async (sql, params) => {
          if (String(sql).includes("NEGATIVE_STOCK_ALERT")) throw new Error("SIMULATED_AUDIT_FAILURE");
          return client.query(sql, params);
        }
      };
      return postStockOperation(wrappedClient, {
        tenantId,
        operationId: `audit_rb_${suffix}`,
        operationType: "WASTAGE",
        referenceType: "WASTAGE",
        referenceId: "audit_rb",
        actorId: mgrId,
        movements: [{ itemCode: "BAR0101", itemName: "Glenfiddich 12 Yr", locationCode: "LOC-BAR", quantity: -0.5, uom: "LTR" }]
      });
    }),
    /SIMULATED_AUDIT_FAILURE/
  );
  const balAfterAuditFail = await db.query(
    "SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'",
    [tenantId]
  );
  assert.equal(Number(balAfterAuditFail.rows[0].quantity), Number(balBeforeAuditFail.rows[0].quantity));

  // 13. Pre-Release-3 orphan ledger row without stock_operations header does not throw 23505 or double-deduct
  const orphanOpId = `cons_${tenantId}_ord_legacy_1_line_1`;
  await db.query(
    `INSERT INTO anchor_local_stock_transactions
     (id, tenant_id, operation_id, transaction_type, status, reference_id, item_code, item_name, location_code, quantity, uom,
      reference_type, reference_line_id, unit_cost, total_cost, performed_by, occurred_at)
     VALUES ($1,$2,$3,'SALE_CONSUMPTION','POSTED','ord_legacy_1','BAR0101','Glenfiddich 12 Yr','LOC-BAR',-0.06,'LTR','ORDER_LINE','line_1',0,0,$4,NOW())`,
    [`txn-legacy-${suffix}`, tenantId, orphanOpId, mgrId]
  );
  const balBeforeLegacyReplay = await db.query(
    "SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'",
    [tenantId]
  );
  const legacyReplayRes = await db.transaction((client) =>
    postStockOperation(client, {
      tenantId,
      operationId: orphanOpId,
      operationType: "SALE_CONSUMPTION",
      referenceType: "ORDER_LINE",
      referenceId: "ord_legacy_1",
      referenceLineId: "line_1",
      actorId: mgrId,
      movements: [{ itemCode: "BAR0101", itemName: "Glenfiddich 12 Yr", locationCode: "LOC-BAR", quantity: -0.06, uom: "LTR" }]
    })
  );
  assert.equal(legacyReplayRes.duplicate, true);
  assert.equal(legacyReplayRes.transactionCount, 1);
  const balAfterLegacyReplay = await db.query(
    "SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='BAR0101' AND location_code='LOC-BAR'",
    [tenantId]
  );
  assert.equal(Number(balAfterLegacyReplay.rows[0].quantity), Number(balBeforeLegacyReplay.rows[0].quantity));

  // 14. Recipe & ingredient persistence via collectionRouter (create -> update/replace ingredients -> approve)
  const { upsertCollectionRecord } = await import("../src/services/collectionRouter.mjs");
  const rcpId = `rcp_test_${suffix}`;
  await upsertCollectionRecord(db, tenantId, mgrId, "recipes", rcpId, {
    id: rcpId,
    recipeCode: `RCP-TEST-${suffix}`,
    recipeName: "Test Soup",
    menuItemId: "menu_test_1",
    status: "DRAFT",
    ingredients: [
      { id: `ri_old_${suffix}`, inventoryItemCode: "RM0207", inventoryItemName: "Old Crab", quantity: 0.1, uom: "KG" }
    ]
  });
  await upsertCollectionRecord(db, tenantId, mgrId, "recipes", rcpId, {
    id: rcpId,
    recipeCode: `RCP-TEST-${suffix}`,
    recipeName: "Test Soup",
    menuItemId: "menu_test_1",
    status: "APPROVED",
    ingredients: [
      { id: `ri_new_${suffix}`, inventoryItemCode: "RM2043", inventoryItemName: "Fresh Cooking Cream", quantity: 0.2, uom: "LTR" }
    ]
  });
  const savedRec = await db.query("SELECT status FROM anchor_local_recipes WHERE tenant_id=$1 AND id=$2", [tenantId, rcpId]);
  assert.equal(savedRec.rows[0].status, "APPROVED");
  const savedIngs = await db.query("SELECT inventory_item_code, quantity FROM anchor_local_recipe_ingredients WHERE tenant_id=$1 AND recipe_id=$2", [tenantId, rcpId]);
  assert.equal(savedIngs.rowCount, 1);
  assert.equal(savedIngs.rows[0].inventory_item_code, "RM2043");
  assert.equal(Number(savedIngs.rows[0].quantity), 0.2);
});
