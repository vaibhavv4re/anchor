import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";
import { invoiceModel } from "../../businessos/platform/billing/invoiceModel.js";
import { offlineStore } from "../../businessos/platform/offline_store/offlineStore.js";
import { DataGateway } from "../../businessos/platform/data/dataGateway.js";
import { CashierWorkspaceView, formatIssuedInvoicePopupMessage, resolveIncludeServiceCharge } from "../../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js";

test("Fix 1 (client): invoiceModel.issueSplitInvoices classifies Bar-only order as BAR with BAR/ prefix", (t) => {
  const tenantId = "tenant_fix1_client";
  const sessId = "sess_fix1_bar";
  const prevRevs = offlineStore.getCollection("bill_revisions") || [];
  const prevInvs = offlineStore.getCollection("invoices") || [];
  t.after(() => {
    offlineStore.setCollection("bill_revisions", prevRevs);
    offlineStore.setCollection("invoices", prevInvs);
  });

  offlineStore.setCollection("bill_revisions", [{
    id: "rev_fix1_bar",
    tenantId,
    sessionId: sessId,
    billNumber: "BILL-BAR1",
    revisionNumber: 1,
    tableNumber: 9,
    tableCode: "A-09",
    items: [{ name: "Black Dog", price: 290, quantity: 2, routing: "BAR", category: "BLENDED WHISKY" }],
    grossSales: 580,
    discountsTotal: 0,
    taxableAmount: 580,
    grandTotal: 638,
    fiscalSections: [
      { section: "FOOD", items: [], subtotal: 0, discounts: 0, taxableAmount: 0, totalTax: 0, sectionTotal: 0 },
      { section: "BAR", items: [{ name: "Black Dog", price: 290, quantity: 2 }], subtotal: 580, discounts: 0, taxableAmount: 580, totalTax: 58, sectionTotal: 638 }
    ]
  }]);
  offlineStore.setCollection("invoices", []);

  const res = invoiceModel.issueSplitInvoices({ sessionId: sessId, tenantId });
  assert.equal(res.invoices.length, 1);
  assert.equal(res.foodInvoice, null);
  assert.ok(res.barInvoice);
  assert.equal(res.barInvoice.billClass, "BAR");
  assert.equal(res.barInvoice.invoiceSeries, "BAR");
  assert.match(res.barInvoice.invoiceNumber, /^INV\/.*R$/);
});

test("Fix 1 (PostgreSQL 16 isolated schema): Bar-only, Food-only, and Mixed Generate Invoice -> Settle flows and INVOICE_CLASS_MISMATCH guard", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const probe = new pg.Pool({ connectionString: dbUrl });
  let pgAvailable = false;
  try {
    await probe.query("SELECT 1");
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  } finally {
    await probe.end().catch(() => {});
  }
  if (!pgAvailable) {
    t.skip("Local PostgreSQL not reachable");
    return;
  }

  const suffix = randomUUID().slice(0, 8);
  const schemaName = `cert_fix1_${suffix}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl });
  await adminPool.query(`CREATE SCHEMA ${schemaName}`);
  const sep = dbUrl.includes("?") ? "&" : "?";
  const scopedUrl = `${dbUrl}${sep}options=-csearch_path%3D${schemaName}`;

  t.after(async () => {
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
  });

  const db = createDatabase(scopedUrl);
  await db.migrate();
  t.after(() => db.close().catch(() => {}));

  const tenantId = `tenant_f1_${suffix}`;
  const cashierId = `cashier_f1_${suffix}`;
  const areaId = `area_f1_${suffix}`;
  const issued = issueToken();

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Fix 1 Test', 'Fix 1 LLP')", [tenantId]);
  await db.query("INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1,$2,'Cashier F1','role-cashier','cashier','scrypt$00$00','ACTIVE')", [cashierId, tenantId]);
  await db.query("INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1,$2,$3,$4,NOW() + INTERVAL '2 hours')", [randomUUID(), tenantId, cashierId, issued.hash]);
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type, pricing_mode) VALUES ($1,$2,'MAIN','Main','DINING','AC')", [areaId, tenantId]);

  const seedSessionWithItems = async (num, items) => {
    const tblId = `tbl_${num}_${suffix}`;
    const sessId = `sess_${num}_${suffix}`;
    const ordId = `ord_${num}_${suffix}`;
    await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number, status) VALUES ($1,$2,$3,$4,$5,'OCCUPIED')", [tblId, tenantId, areaId, `T-F${num}`, 80 + num]);
    await db.query("INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, pricing_mode, status, bill_status, opened_by) VALUES ($1,$2,$3,$4,$5,'AC','BILL_GENERATED','GENERATED',$6)", [sessId, tenantId, tblId, `T-F${num}`, 80 + num, cashierId]);
    const subtotal = items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
    await db.query(
      "INSERT INTO anchor_local_orders (id, tenant_id, session_id, order_number, order_status, created_by, idempotency_key, request_hash, payload, subtotal) VALUES ($1,$2,$3,$4,'CONFIRMED',$5,$6,'h',$7::jsonb,$8)",
      [ordId, tenantId, sessId, `ORD-F${num}`, cashierId, `k_${ordId}`, JSON.stringify({ id: ordId, items }), subtotal]
    );
    return sessId;
  };

  const barSess = await seedSessionWithItems(1, [
    { id: randomUUID(), lineNumber: 1, itemCode: "RC-BAR-143", itemName: "Black Dog Deluxe (60 ml)", category: "WHISKY", quantity: 2, unitPrice: 290, routing: "BAR" },
    { id: randomUUID(), lineNumber: 2, itemCode: "RC-BAR-206", itemName: "Hefeweizen (330 ml)", category: "CRAFT BEER", quantity: 1, unitPrice: 360, routing: "BAR" },
    { id: randomUUID(), lineNumber: 3, itemCode: "RC-BAR-171", itemName: "Greater Than London Dry (60 ml)", category: "GIN", quantity: 1, unitPrice: 190, routing: "BAR" }
  ]);
  const foodSess = await seedSessionWithItems(2, [
    { id: randomUUID(), lineNumber: 1, itemCode: "FOOD-F1", itemName: "Paneer Tikka", category: "STARTERS", quantity: 2, unitPrice: 250, routing: "KITCHEN_LINE" }
  ]);
  const mixedSess = await seedSessionWithItems(3, [
    { id: randomUUID(), lineNumber: 1, itemCode: "FOOD-F1", itemName: "Paneer Tikka", category: "STARTERS", quantity: 1, unitPrice: 250, routing: "KITCHEN_LINE" },
    { id: randomUUID(), lineNumber: 2, itemCode: "RC-BAR-143", itemName: "Black Dog Deluxe (60 ml)", category: "WHISKY", quantity: 1, unitPrice: 290, routing: "BAR" }
  ]);
  const mismatchSess = await seedSessionWithItems(4, [
    { id: randomUUID(), lineNumber: 1, itemCode: "RC-BAR-143", itemName: "Black Dog Deluxe (60 ml)", category: "WHISKY", quantity: 1, unitPrice: 290, routing: "BAR" }
  ]);

  const server = createHttpServer({ database: db, config: { host: "127.0.0.1", port: 0, appVersion: "test" } });
  const baseUrl = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const authHeaders = { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" };

  // 1. Bar-only: Generate Invoice -> Retry -> Settle (CASH 900 + Waiver 219) => STILL 1 BAR invoice
  const barDiscounts = [{ discountType: "CASHIER_PERCENTAGE", discountPercent: 10, discountAmount: 113, reason: "10% off" }];
  const g1 = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: barSess, discountRecords: barDiscounts, includeServiceCharge: false })
  });
  const g1Json = await g1.json();
  assert.equal(g1.status, 201, JSON.stringify(g1Json));
  assert.equal(g1Json.invoices.length, 1);
  assert.equal(g1Json.invoices[0].billClass, "BAR");
  assert.match(g1Json.invoices[0].invoiceNumber, /^BAR\//);
  assert.equal(g1Json.invoices[0].grandTotalPayable, 1119);
  assert.equal(
    formatIssuedInvoicePopupMessage(g1Json),
    `Official tax invoice ${g1Json.invoices[0].invoiceNumber} generated. Payable ₹1119.00.`
  );

  // Retry Generate Invoice -> no duplicate
  const g1Retry = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: barSess, discountRecords: barDiscounts, includeServiceCharge: false })
  });
  assert.equal(g1Retry.status, 201);
  const g1RetryJson = await g1Retry.json();
  assert.equal(g1RetryJson.invoices[0].invoiceNumber, g1Json.invoices[0].invoiceNumber);

  // Settle Bar-only session -> must reuse that exact BAR invoice
  const sBar = await fetch(`${baseUrl}/api/sessions/${barSess}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: `settle_bar_${suffix}`,
      settlementType: "SETTLED_WITH_WAIVER",
      entries: [{ paymentMethod: "CASH", amount: 900 }],
      waiver: { waiveRemaining: true, reason: "Customer concession" },
      discountRecords: barDiscounts,
      includeServiceCharge: false
    })
  });
  const sBarJson = await sBar.json();
  assert.equal(sBar.status, 201, JSON.stringify(sBarJson));
  assert.equal(sBarJson.invoices.length, 1);
  assert.equal(sBarJson.invoices[0].invoiceNumber, g1Json.invoices[0].invoiceNumber);

  const barDbInvs = await db.query("SELECT bill_class, invoice_number, gross_sales, discounts_total FROM anchor_local_invoices WHERE tenant_id=$1 AND session_id=$2", [tenantId, barSess]);
  assert.equal(barDbInvs.rowCount, 1);
  assert.equal(barDbInvs.rows[0].bill_class, "BAR");
  assert.equal(Number(barDbInvs.rows[0].gross_sales), 1130);
  assert.equal(Number(barDbInvs.rows[0].discounts_total), 113);

  // 2. Food-only: Generate Invoice -> Settle => 1 FOOD invoice
  const gFood = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: foodSess, includeServiceCharge: false })
  });
  const gFoodJson = await gFood.json();
  assert.equal(gFood.status, 201);
  assert.equal(gFoodJson.invoices[0].billClass, "FOOD");
  assert.match(gFoodJson.invoices[0].invoiceNumber, /^INV\//);
  assert.equal(
    formatIssuedInvoicePopupMessage(gFoodJson),
    `Official tax invoice ${gFoodJson.invoices[0].invoiceNumber} generated. Payable ₹${Number(gFoodJson.invoices[0].grandTotalPayable).toFixed(2)}.`
  );
  // Explicit B-05 rounding check: pre-rounding 2392.50 -> popup shows 2393.00 and server INV/ number
  assert.equal(
    formatIssuedInvoicePopupMessage({
      invoices: [{ billClass: "FOOD", invoiceNumber: "INV/26-27/00001", grandTotal: 2392.5, grandTotalPayable: 2393 }],
      billRevision: { grandTotal: 2392.5, grandTotalPayable: 2393 }
    }),
    "Official tax invoice INV/26-27/00001 generated. Payable ₹2393.00."
  );

  const sFood = await fetch(`${baseUrl}/api/sessions/${foodSess}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ idempotencyKey: `settle_food_${suffix}`, entries: [{ paymentMethod: "UPI", amount: gFoodJson.invoices[0].grandTotalPayable }], includeServiceCharge: false })
  });
  assert.equal(sFood.status, 201);
  const foodDbInvs = await db.query("SELECT bill_class FROM anchor_local_invoices WHERE tenant_id=$1 AND session_id=$2", [tenantId, foodSess]);
  assert.equal(foodDbInvs.rowCount, 1);
  assert.equal(foodDbInvs.rows[0].bill_class, "FOOD");

  // 3. Mixed Food+Bar: Generate Invoice -> Settle => 1 FOOD + 1 BAR
  const gMix = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: mixedSess, includeServiceCharge: false })
  });
  const gMixJson = await gMix.json();
  assert.equal(gMix.status, 201);
  assert.equal(gMixJson.invoices.length, 2);
  const mixFood = gMixJson.invoices.find(i => i.billClass === "FOOD");
  const mixBar = gMixJson.invoices.find(i => i.billClass === "BAR");
  assert.equal(
    formatIssuedInvoicePopupMessage(gMixJson),
    `Official invoices generated: Food GST ${mixFood.invoiceNumber} + Bar VAT ${mixBar.invoiceNumber}. Combined payable ₹${Number(gMixJson.billRevision.grandTotalPayable).toFixed(2)}.`
  );
  const sMix = await fetch(`${baseUrl}/api/sessions/${mixedSess}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ idempotencyKey: `settle_mix_${suffix}`, entries: [{ paymentMethod: "CARD", amount: gMixJson.billRevision.grandTotalPayable }], includeServiceCharge: false })
  });
  assert.equal(sMix.status, 201);
  const mixDbInvs = await db.query("SELECT bill_class FROM anchor_local_invoices WHERE tenant_id=$1 AND session_id=$2 ORDER BY bill_class", [tenantId, mixedSess]);
  assert.deepEqual(mixDbInvs.rows.map(r => r.bill_class), ["BAR", "FOOD"]);

  // 4. Incompatible existing FOOD invoice on a BAR-only session => 409 INVOICE_CLASS_MISMATCH
  await db.query(
    "INSERT INTO anchor_local_invoices (id, tenant_id, session_id, invoice_number, bill_class, grand_total, status, data) VALUES ($1,$2,$3,'INV/26-27/BAD','FOOD',319,'ISSUED','{}'::jsonb)",
    [`inv_bad_${suffix}`, tenantId, mismatchSess]
  );
  const mismatchRes = await fetch(`${baseUrl}/api/sessions/${mismatchSess}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ idempotencyKey: `settle_bad_${suffix}`, entries: [{ paymentMethod: "CASH", amount: 319 }], includeServiceCharge: false })
  });
  assert.equal(mismatchRes.status, 409);
  const mismatchJson = await mismatchRes.json();
  assert.match(mismatchJson.error || "", /INVOICE_CLASS_MISMATCH/);
});

test("D-03 regression (client + real DataGateway): #btn-cashier-issue-inv detects dg.lanAuthoritative boolean, awaits POST /api/invoices, and displays server invoice number", async (t) => {
  const tenantId = "tenant_h0qc7wf";
  const sessId = "sess_d03";
  const prevRevs = offlineStore.getCollection("bill_revisions") || [];
  const prevTenants = offlineStore.getCollection("tenants") || [];
  const prevAlert = globalThis.alert;
  const origGetDg = invoiceModel._getDataGateway;
  t.after(() => {
    offlineStore.setCollection("bill_revisions", prevRevs);
    offlineStore.setCollection("tenants", prevTenants);
    globalThis.alert = prevAlert;
    invoiceModel._getDataGateway = origGetDg;
  });

  offlineStore.setCollection("tenants", [{ tenantId, name: "Anchor" }]);
  offlineStore.setCollection("bill_revisions", [{
    id: "rev_d03",
    tenantId,
    sessionId: sessId,
    billNumber: "BILL-D03",
    revisionNumber: 1,
    grandTotal: 1650,
    discountRecords: [],
    serviceChargeApplied: true
  }]);

  const calls = [];
  const mockCloudAdapter = {
    async _request(method, path, body) {
      calls.push({ method, path, body });
      return {
        invoice: { id: "inv_d03", billClass: "FOOD", invoiceNumber: "INV/26-27/00003", grandTotal: 1650, grandTotalPayable: 1650 },
        invoices: [{ id: "inv_d03", billClass: "FOOD", invoiceNumber: "INV/26-27/00003", grandTotal: 1650, grandTotalPayable: 1650 }],
        billRevision: { id: "rev_d03", grandTotal: 1650, grandTotalPayable: 1650 }
      };
    },
    async getCollection() {
      return { success: true, data: [] };
    }
  };
  const dg = new DataGateway({ lanAuthoritative: true, isOnline: true, cloudAdapter: mockCloudAdapter });
  invoiceModel._getDataGateway = () => dg;

  const alerts = [];
  globalThis.alert = (msg) => alerts.push(msg);

  let clickHandler = null;
  const fakeBtn = {
    disabled: false,
    addEventListener(ev, fn) {
      if (ev === "click") clickHandler = fn;
    }
  };
  const view = new CashierWorkspaceView();
  view.selectedSessionId = sessId;
  view.container = {
    querySelector: (sel) => (sel === "#btn-cashier-issue-inv" ? fakeBtn : null),
    querySelectorAll: () => []
  };
  view.updateContent = () => {};
  view.bindInboxEvents();

  assert.equal(typeof clickHandler, "function");
  await clickHandler();

  assert.equal(calls.length, 1, "POST /api/invoices must be called once when dg.lanAuthoritative === true");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/api/invoices");
  assert.equal(calls[0].body.sessionId, sessId);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0], "Official tax invoice INV/26-27/00003 generated. Payable ₹1650.00.");
  assert.equal(fakeBtn.disabled, false);
});

test("B-02 regression: resolveIncludeServiceCharge preserves removed service charge even when billingSource/serviceChargeApplied are null", () => {
  // B-02 Rev 4 shape (server-generated before fix)
  assert.equal(resolveIncludeServiceCharge({ service_charge_amount: "0.00" }), false);
  assert.equal(resolveIncludeServiceCharge({ serviceChargeAmount: 0 }), false);
  // Explicit boolean always wins
  assert.equal(resolveIncludeServiceCharge({ serviceChargeApplied: false, serviceChargeAmount: 90 }), false);
  assert.equal(resolveIncludeServiceCharge({ serviceChargeApplied: true, serviceChargeAmount: 0 }), true);
  // A-02 shape (service charge applied)
  assert.equal(resolveIncludeServiceCharge({ service_charge_amount: "112.50" }), true);
  assert.equal(resolveIncludeServiceCharge(null), true);
});
