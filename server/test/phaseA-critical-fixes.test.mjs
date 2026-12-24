import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";
import { productionBatchModel } from "../../businessos/platform/kitchen/productionBatchModel.js";
import { offlineStore } from "../../businessos/platform/offline_store/offlineStore.js";
import { evaluateMenuItemOffer, evaluateCartOffers, getNextOfferBoundary } from "../../businessos/platform/offers/offerEngine.js";

test("CRIT-01: Captain client persists one operationId per draft submission across retries/refresh and resets on payload change", async () => {
  const src = readFileSync(new URL("../captain/app.js", import.meta.url), "utf8")
    .replace(/^\s*import\s+\{[^}]*\}\s+from\s+["']\/businessos\/platform\/offers\/offerEngine\.js["'];?\s*$/m, "");
  const storage = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); }
  };
  const elements = new Map();
  const makeEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, { id, value: "", textContent: "", innerHTML: "", hidden: false, disabled: false, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {} });
    }
    return elements.get(id);
  };

  let fetchCalls = [];
  let shouldFailNext = true;
  let uuidCounter = 0;

  const sandbox = {
    console,
    evaluateMenuItemOffer,
    evaluateCartOffers,
    getNextOfferBoundary,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Set,
    Map,
    Error,
    setTimeout,
    clearTimeout,
    localStorage: mockLocalStorage,
    sessionStorage: { getItem: () => "tok_test", setItem() {}, removeItem() {} },
    crypto: { randomUUID: () => `op-uuid-${++uuidCounter}` },
    document: {
      getElementById: makeEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}
    },
    window: { addEventListener() {}, navigator: {} },
    navigator: {},
    fetch: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      fetchCalls.push({ url, method: opts.method, body });
      if (url === "/api/orders" && shouldFailNext) {
        throw new Error("NETWORK_DROPPED");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, order: { id: "ord_1" }, tables: [], sessions: [], menu: [], orders: [], tickets: [], areas: [] })
      };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  // Set active session and draft
  vm.runInContext(`
    state.selectedSessionId = "sess_cap_1";
    state.draft = [{ key: "k1", itemCode: "FOOD-01", variantId: null, variantName: null, price: 200, quantity: 2, notes: "no onion" }];
    state.orderNote = "rush";
    saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
  `, sandbox);

  // Attempt 1 fails (dropped network after commit)
  fetchCalls = [];
  await vm.runInContext("fireDraftOrder()", sandbox);
  const orderCalls = () => fetchCalls.filter((c) => c.method === "POST" && c.url === "/api/orders");
  assert.equal(orderCalls().length, 1);
  const firstKey = orderCalls()[0].body.idempotencyKey;
  assert.equal(firstKey, "op-uuid-1");

  // Draft and operationId remain persisted in localStorage
  const persisted = JSON.parse(mockLocalStorage.getItem("anchor_captain_drafts"));
  assert.equal(persisted.sess_cap_1.operationId, firstKey);

  // Simulate page refresh recovery and retry 2 -> must reuse exact same key
  vm.runInContext(`applyLoadedDraft("sess_cap_1");`, sandbox);
  await vm.runInContext("fireDraftOrder()", sandbox);
  assert.equal(orderCalls().length, 2);
  assert.equal(orderCalls()[1].body.idempotencyKey, firstKey);

  // Modify draft payload -> operationId must reset for the new payload
  vm.runInContext(`
    state.draft[0].quantity = 3;
    saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
  `, sandbox);
  shouldFailNext = false;
  await vm.runInContext("fireDraftOrder()", sandbox);
  assert.equal(orderCalls().length, 3);
  assert.notEqual(orderCalls()[2].body.idempotencyKey, firstKey);

  // After server confirmation, draft & operationId are cleared
  assert.equal(mockLocalStorage.getItem("anchor_captain_drafts"), "{}");
});

test("CRIT-01 & CRIT-02 (PostgreSQL 16): Order 5x retry creates 1 order/ticket and rejects payload mismatch; batch completion is atomic & idempotent", async (t) => {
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
  const tenantId = `tenant_pa_${suffix}`;
  const chefId = `chef_pa_${suffix}`;
  const areaId = `area_pa_${suffix}`;
  const tableId = `tbl_pa_${suffix}`;
  const sessId = `sess_pa_${suffix}`;
  const issued = issueToken();

  t.after(async () => {
    try {
      await db.query("DELETE FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_transactions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_operations WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_balances WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_inventory WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_print_jobs WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tickets WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_orders WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_menu_items WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_table_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tables WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_dining_areas WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_operational_records WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_staff WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tenants WHERE id=$1", [tenantId]);
    } finally {
      await db.close();
    }
  });

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Phase A Test', 'Phase A Test LLP')", [tenantId]);
  await db.query(
    "INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1,$2,$3,'role-chef','kitchen','scrypt$00$00','ACTIVE')",
    [chefId, tenantId, "Chef Test"]
  );
  await db.query(
    "INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1,$2,$3,$4,NOW() + INTERVAL '2 hours')",
    [randomUUID(), tenantId, chefId, issued.hash]
  );
  // Also create a manager session for /api/orders
  const mgrId = `mgr_pa_${suffix}`;
  const mgrIssued = issueToken();
  await db.query(
    "INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1,$2,$3,'role-manager','floor','scrypt$00$00','ACTIVE')",
    [mgrId, tenantId, "Mgr Test"]
  );
  await db.query(
    "INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1,$2,$3,$4,NOW() + INTERVAL '2 hours')",
    [randomUUID(), tenantId, mgrId, mgrIssued.hash]
  );

  await db.query(
    "INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type, pricing_mode) VALUES ($1,$2,'MAIN','Main','DINING','AC')",
    [areaId, tenantId]
  );
  await db.query(
    "INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number, status) VALUES ($1,$2,$3,'T-PA1',91,'OCCUPIED')",
    [tableId, tenantId, areaId]
  );
  await db.query(
    "INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, pricing_mode, status, bill_status, opened_by) VALUES ($1,$2,$3,'T-PA1',91,'AC','OCCUPIED','UNBILLED',$4)",
    [sessId, tenantId, tableId, mgrId]
  );
  await db.query(
    "INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, routing, lifecycle_status, availability_status) VALUES ($1,$2,'FOOD-PA1','Dal Makhani','MAIN',300,'KITCHEN_LINE','ACTIVE','AVAILABLE')",
    [randomUUID(), tenantId]
  );
  await db.query(
    "INSERT INTO anchor_local_inventory (uuid, tenant_id, item_code, item_name, item_type, base_uom, negative_stock_policy) VALUES ($1,$2,'RM-TOM','Tomatoes','RAW_MATERIAL','KG','ALLOW_WITH_ALERT'), ($3,$2,'SFG-GRAVY','Makhani Gravy','SEMI_FINISHED','KG','ALLOW_WITH_ALERT')",
    [randomUUID(), tenantId, randomUUID()]
  );
  await db.query(
    "INSERT INTO anchor_local_stock_balances (id, tenant_id, item_code, location_code, quantity) VALUES ($1,$2,'RM-TOM','LOC-MWH',20)",
    [randomUUID(), tenantId]
  );

  const server = createHttpServer({ database: db, config: { host: "127.0.0.1", port: 0, appVersion: "test" } });
  const baseUrl = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 1. CRIT-01: 5 retries with same idempotencyKey produce exactly 1 order & 1 ticket
  const orderKey = `cap-retry-${suffix}`;
  const orderBody = { sessionId: sessId, idempotencyKey: orderKey, items: [{ itemCode: "FOOD-PA1", quantity: 2 }] };
  const orderIds = [];
  for (let i = 0; i < 5; i += 1) {
    const r = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mgrIssued.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(orderBody)
    });
    assert.equal(r.status, 201);
    const j = await r.json();
    orderIds.push(j.order.id);
  }
  assert.equal(new Set(orderIds).size, 1);
  const ordCnt = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_orders WHERE tenant_id=$1", [tenantId]);
  const tktCnt = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_tickets WHERE tenant_id=$1", [tenantId]);
  assert.equal(ordCnt.rows[0].cnt, 1);
  assert.equal(tktCnt.rows[0].cnt, 1);

  // Conflicting payload with same key must be rejected with 409
  const conflictRes = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mgrIssued.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: sessId, idempotencyKey: orderKey, items: [{ itemCode: "FOOD-PA1", quantity: 5 }] })
  });
  assert.equal(conflictRes.status, 409);

  // 2. CRIT-02: Zero-movement batch rejected unless allowZeroMovements=true
  const zeroRes = await fetch(`${baseUrl}/api/production/batches/batch_zero_${suffix}/complete`, {
    method: "POST",
    headers: { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sourceLocationCode: "LOC-MWH", targetLocationCode: "LOC-KITCHEN", ingredientsConsumed: [] })
  });
  assert.equal(zeroRes.status, 400);

  // 3. CRIT-02: Batch completion posts atomically and retries are idempotent without duplicating balances
  const batchId = `batch_pa_${suffix}`;
  const batchPayload = {
    batchNumber: batchId,
    sourceLocationCode: "LOC-MWH",
    targetLocationCode: "LOC-KITCHEN",
    outputItemCode: "SFG-GRAVY",
    outputItemName: "Makhani Gravy",
    outputUom: "KG",
    actualOutputQty: 8,
    ingredientsConsumed: [{ itemCode: "RM-TOM", itemName: "Tomatoes", quantity: 4, uom: "KG" }]
  };
  const b1 = await fetch(`${baseUrl}/api/production/batches/${batchId}/complete`, {
    method: "POST",
    headers: { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(batchPayload)
  });
  assert.equal(b1.status, 200);

  // Retry identical payload -> must not deduct or credit twice
  const b2 = await fetch(`${baseUrl}/api/production/batches/${batchId}/complete`, {
    method: "POST",
    headers: { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(batchPayload)
  });
  assert.equal(b2.status, 200);
  const b2Json = await b2.json();
  assert.equal(b2Json.stockResult.duplicate, true);

  // Retry conflicting payload -> 409
  const b3 = await fetch(`${baseUrl}/api/production/batches/${batchId}/complete`, {
    method: "POST",
    headers: { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...batchPayload, actualOutputQty: 12 })
  });
  assert.equal(b3.status, 409);

  const mwhBal = await db.query(
    "SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='RM-TOM' AND location_code='LOC-MWH'",
    [tenantId]
  );
  const kitBal = await db.query(
    "SELECT quantity FROM anchor_local_stock_balances WHERE tenant_id=$1 AND item_code='SFG-GRAVY' AND location_code='LOC-KITCHEN'",
    [tenantId]
  );
  assert.equal(Number(mwhBal.rows[0].quantity), 16);
  assert.equal(Number(kitBal.rows[0].quantity), 8);
});

test("CRIT-02 & CRIT-03: productionBatchModel awaits LAN PostgreSQL confirmation and computes proportional + decimal yield", async (t) => {
  const prevWindow = globalThis.window;
  const tenantId = "tenant_batch_calc_test";
  const prevBatches = offlineStore.getCollection("production_batches") || [];
  const prevInv = offlineStore.getCollection("inventory") || [];
  t.after(() => {
    globalThis.window = prevWindow;
    offlineStore.setCollection("production_batches", prevBatches);
    offlineStore.setCollection("inventory", prevInv);
  });

  offlineStore.setCollection("inventory", [
    { id: "RM-01", itemCode: "RM-01", itemName: "Tomato", unitCost: 100, tenantId }
  ]);

  const seedBatch = (id, plannedPortions = 50, plannedQty = 10) => {
    const batches = offlineStore.getCollection("production_batches") || [];
    batches.unshift({
      id,
      batchNumber: id,
      recipeId: "rec_1",
      recipeName: "Test Gravy",
      station: "KITCHEN",
      sourceLocationCode: "LOC-MWH",
      targetLocationCode: "LOC-KITCHEN",
      outputItemCode: "SFG-01",
      outputItemName: "Gravy",
      outputUom: "KG",
      status: "PLANNED",
      plannedPortions,
      plannedCostPerPortion: 20,
      plannedIngredients: [{ inventoryItemId: "RM-01", name: "Tomato", plannedQty, unit: "KG" }],
      tenantId
    });
    offlineStore.setCollection("production_batches", batches);
  };

  // 1. LAN failure must NOT mark batch COMPLETED locally
  seedBatch("b_fail", 50, 10);
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          cloudAdapter: { _request: async () => { throw new Error("PG_TX_FAILED"); } },
          getCollection: async () => [],
          getCachedCollection: (col) => offlineStore.getCollection(col) || []
        }
      }
    }
  };
  await assert.rejects(
    () => productionBatchModel.completeProductionBatch({ batchId: "b_fail", actualPortionsProduced: 40, tenantId }),
    /PG_TX_FAILED/
  );
  const failedBatch = (offlineStore.getCollection("production_batches") || []).find((b) => b.id === "b_fail");
  assert.equal(failedBatch.status, "PLANNED");

  // 2. Proportional yield (50 planned -> 40, 50, 60) and fractional decimal (25 planned -> 12.5)
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          cloudAdapter: { _request: async (_m, _p, body) => ({ batch: body.batch }) },
          getCollection: async () => [],
          getCachedCollection: (col) => offlineStore.getCollection(col) || []
        }
      }
    }
  };

  seedBatch("b_40", 50, 10);
  const r40 = await productionBatchModel.completeProductionBatch({ batchId: "b_40", actualPortionsProduced: 40, tenantId });
  assert.equal(r40.status, "COMPLETED");
  assert.equal(r40.yieldPercent, 80);
  assert.equal(r40.actualIngredients[0].actualQty, 8);

  seedBatch("b_50", 50, 10);
  const r50 = await productionBatchModel.completeProductionBatch({ batchId: "b_50", actualPortionsProduced: 50, tenantId });
  assert.equal(r50.yieldPercent, 100);
  assert.equal(r50.actualIngredients[0].actualQty, 10);

  seedBatch("b_60", 50, 10);
  const r60 = await productionBatchModel.completeProductionBatch({ batchId: "b_60", actualPortionsProduced: 60, tenantId });
  assert.equal(r60.yieldPercent, 120);
  assert.equal(r60.actualIngredients[0].actualQty, 12);

  seedBatch("b_frac", 25, 10);
  const rFrac = await productionBatchModel.completeProductionBatch({ batchId: "b_frac", actualPortionsProduced: "12.5", tenantId });
  assert.equal(rFrac.actualPortionsProduced, 12.5);
  assert.equal(rFrac.yieldPercent, 50);
  assert.equal(rFrac.actualIngredients[0].actualQty, 5);
});
