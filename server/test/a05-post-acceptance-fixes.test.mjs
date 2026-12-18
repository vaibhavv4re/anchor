import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import pg from "pg";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";
import { LanDataAdapter } from "../../businessos/platform/data/adapters/lanDataAdapter.js";
import { CashierWorkspaceView } from "../../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js";
import { offlineStore } from "../../businessos/platform/offline_store/offlineStore.js";

test("A-05 Fix 1 & Fix 2 (unit): LanDataAdapter normalizes revision/payment metadata & CashierWorkspaceView uses neutral wording without Invalid Date", () => {
  const adapter = new LanDataAdapter({ baseUrl: "http://127.0.0.1:4100" });
  const rawRev = {
    id: "rev_a05_unit",
    tenant_id: "t1",
    session_id: "s1",
    bill_number: "BILL-1",
    revision_number: 2,
    revision_status: "GENERATED",
    invoice_status: "NOT_ISSUED",
    payment_status: "UNPAID",
    grand_total: "943.00",
    created_at: "2026-12-18T10:15:00.000Z",
    data: { id: "rev_a05_unit", billNumber: "BILL-1", grandTotal: 943 }
  };
  const normRev = adapter._normalizeRow(rawRev);
  assert.equal(normRev.revisionNumber, 2);
  assert.equal(normRev.revisionStatus, "GENERATED");
  assert.equal(normRev.invoiceStatus, "NOT_ISSUED");
  assert.equal(normRev.paymentStatus, "UNPAID");
  assert.equal(normRev.createdAt, "2026-12-18T10:15:00.000Z");

  const rawPay = {
    id: "pay_a05_unit",
    tenant_id: "t1",
    session_id: "s1",
    payment_method: "CASH",
    amount: "500.00",
    received_by: "staff_shanu",
    created_at: "2026-12-18T10:20:00.000Z",
    data: { id: "pay_a05_unit", receivedByName: "Shanu", amount: 500 }
  };
  const normPay = adapter._normalizeRow(rawPay);
  assert.equal(normPay.receivedBy, "staff_shanu");
  assert.equal(normPay.receivedByName, "Shanu");
  assert.equal(normPay.receivedAt, "2026-12-18T10:20:00.000Z");
  assert.equal(normPay.paymentMethod, "CASH");

  const src = fs.readFileSync(
    new URL("../../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js", import.meta.url),
    "utf8"
  );
  assert.ok(src.includes("One payment settles this bill"), "Expected neutral settlement wording");
  assert.ok(!src.includes("one payment settles Food + Bar"), "Misleading Food + Bar wording must be removed");
});

test("A-05 Fix 3 (unit): CashierWorkspaceView.renderCashierReports resolves cashier from payment/waiver/invoice without using logged-in user", () => {
  const prevInvs = offlineStore.getCollection("invoices") || [];
  const prevPays = offlineStore.getCollection("payments") || [];
  const prevRevs = offlineStore.getCollection("bill_revisions") || [];
  const prevSess = offlineStore.getCollection("table_sessions") || [];
  const prevWaiv = offlineStore.getCollection("commercial_waivers") || [];
  const prevTenants = offlineStore.getCollection("tenants") || [];
  try {
    const nowIso = new Date().toISOString();
    offlineStore.setCollection("tenants", [{ tenantId: "t_rep", name: "Anchor" }]);
    offlineStore.setCollection("table_sessions", [{ id: "sess_rep", tenantId: "t_rep", tableCode: "A-05", tableNumber: 5 }]);
    offlineStore.setCollection("bill_revisions", [{ id: "rev_rep", tenantId: "t_rep", sessionId: "sess_rep", revisionNumber: 1, grandTotal: 943, createdAt: nowIso }]);
    // Simulate historical invoice lacking cashierName while payment ledger has receivedByName='Shanu'
    offlineStore.setCollection("invoices", [{
      id: "inv_rep", tenantId: "t_rep", sessionId: "sess_rep", billNumber: "BILL-A05",
      invoiceNumber: "BAR/26-27/00005", billClass: "BAR", grandTotal: 943, grossSales: 943, discountsTotal: 0, issuedAt: nowIso
    }]);
    offlineStore.setCollection("payments", [{
      id: "pay_rep", tenantId: "t_rep", sessionId: "sess_rep", paymentMethod: "CASH",
      amount: 500, receivedBy: "staff_shanu", receivedByName: "Shanu", receivedAt: nowIso
    }]);
    offlineStore.setCollection("commercial_waivers", [{
      id: "wvr_rep", tenantId: "t_rep", sessionId: "sess_rep", amount: 443, reason: "Rounding", cashierName: "Shanu"
    }]);

    const view = new CashierWorkspaceView();
    view.viewDateFilters.reports = { preset: "all", from: "", to: "" };
    const html = view.renderCashierReports();
    assert.ok(html.includes("<td>Shanu</td>"), "Bill Register should attribute cashier 'Shanu' from payment/waiver records");
  } finally {
    offlineStore.setCollection("invoices", prevInvs);
    offlineStore.setCollection("payments", prevPays);
    offlineStore.setCollection("bill_revisions", prevRevs);
    offlineStore.setCollection("table_sessions", prevSess);
    offlineStore.setCollection("commercial_waivers", prevWaiv);
    offlineStore.setCollection("tenants", prevTenants);
  }
});

test("A-05 Fixes 1 & 3 (PostgreSQL 16 isolated schema): server persists revisionStatus, createdAt, receivedAt, and cashierName across Generate Invoice & Settle", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) { t.skip("DATABASE_URL not set"); return; }
  const probe = new pg.Pool({ connectionString: dbUrl });
  let pgAvailable = false;
  try { await probe.query("SELECT 1"); pgAvailable = true; } catch { pgAvailable = false; } finally { await probe.end().catch(() => {}); }
  if (!pgAvailable) { t.skip("Local PostgreSQL not reachable"); return; }

  const suffix = randomUUID().slice(0, 8);
  const schemaName = `cert_a05_${suffix}`;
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

  const tenantId = `tenant_a05_${suffix}`;
  const cashierId = `cashier_shanu_${suffix}`;
  const cashierBId = `cashier_riya_${suffix}`;
  const areaId = `area_a05_${suffix}`;
  const tblId = `tbl_a05_${suffix}`;
  const sessId = `sess_a05_${suffix}`;
  const ordId = `ord_a05_${suffix}`;
  const issued = issueToken();
  const issuedB = issueToken();

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'A05 Test', 'A05 LLP')", [tenantId]);
  await db.query("INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1,$2,'Shanu','role-cashier','cashier','scrypt$00$00','ACTIVE')", [cashierId, tenantId]);
  await db.query("INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1,$2,'Riya','role-cashier','cashier','scrypt$00$00','ACTIVE')", [cashierBId, tenantId]);
  await db.query("INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1,$2,$3,$4,NOW() + INTERVAL '2 hours')", [randomUUID(), tenantId, cashierId, issued.hash]);
  await db.query("INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1,$2,$3,$4,NOW() + INTERVAL '2 hours')", [randomUUID(), tenantId, cashierBId, issuedB.hash]);
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type, pricing_mode) VALUES ($1,$2,'MAIN','Main','DINING','AC')", [areaId, tenantId]);
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number, status) VALUES ($1,$2,$3,'A-05',5,'OCCUPIED')", [tblId, tenantId, areaId]);
  await db.query("INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, pricing_mode, status, bill_status, opened_by) VALUES ($1,$2,$3,'A-05',5,'AC','BILL_GENERATED','GENERATED',$4)", [sessId, tenantId, tblId, cashierId]);
  await db.query(
    "INSERT INTO anchor_local_orders (id, tenant_id, session_id, order_number, order_status, created_by, idempotency_key, request_hash, payload, subtotal) VALUES ($1,$2,$3,'ORD-A05','CONFIRMED',$4,'k_a05','h',$5::jsonb,290)",
    [ordId, tenantId, sessId, cashierId, JSON.stringify({ id: ordId, items: [{ id: randomUUID(), lineNumber: 1, itemCode: "RC-BAR-143", itemName: "Black Dog (60 ml)", category: "WHISKY", quantity: 1, unitPrice: 290, routing: "BAR" }] })]
  );

  const server = createHttpServer({ database: db, config: { host: "127.0.0.1", port: 0, appVersion: "test" } });
  const baseUrl = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const authHeaders = { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" };

  // 1. Generate bill revision -> verify revisionStatus & createdAt
  const revRes = await fetch(`${baseUrl}/api/sessions/${sessId}/bill-revisions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ includeServiceCharge: false })
  });
  const revJson = await revRes.json();
  assert.equal(revRes.status, 201, JSON.stringify(revJson));
  assert.equal(revJson.billRevision.revisionNumber, 1);
  assert.equal(revJson.billRevision.revisionStatus, "GENERATED");
  assert.ok(Number.isFinite(new Date(revJson.billRevision.createdAt).getTime()), "billRevision.createdAt must be a valid timestamp");

  // 2. Cashier A (Shanu) Generates Invoice -> verify cashierName='Shanu' persisted on invoice
  const invRes = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: sessId, includeServiceCharge: false })
  });
  const invJson = await invRes.json();
  assert.equal(invRes.status, 201, JSON.stringify(invJson));
  assert.equal(invJson.invoices[0].cashierName, "Shanu");
  assert.equal(invJson.invoices[0].cashierId, cashierId);

  // 2b. Cashier B (Riya) retries Generate Invoice -> same invoice reused, original Shanu attribution preserved
  const authHeadersB = { Authorization: `Bearer ${issuedB.token}`, "Content-Type": "application/json" };
  const invRetryRes = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeadersB,
    body: JSON.stringify({ sessionId: sessId, includeServiceCharge: false })
  });
  const invRetryJson = await invRetryRes.json();
  assert.equal(invRetryRes.status, 201, JSON.stringify(invRetryJson));
  assert.equal(invRetryJson.invoices.length, 1);
  assert.equal(invRetryJson.invoices[0].id, invJson.invoices[0].id);
  assert.equal(invRetryJson.invoices[0].invoiceNumber, invJson.invoices[0].invoiceNumber);
  assert.equal(invRetryJson.invoices[0].cashierId, cashierId);
  assert.equal(invRetryJson.invoices[0].cashierName, "Shanu");

  // 3. Cashier B (Riya) settles -> reuses same invoice, preserves Shanu on invoice, records Riya on payment
  const settleRes = await fetch(`${baseUrl}/api/sessions/${sessId}/settle`, {
    method: "POST",
    headers: authHeadersB,
    body: JSON.stringify({
      idempotencyKey: `settle_a05_${suffix}`,
      entries: [{ paymentMethod: "CASH", amount: invJson.invoices[0].grandTotalPayable }],
      includeServiceCharge: false
    })
  });
  const settleJson = await settleRes.json();
  assert.equal(settleRes.status, 201, JSON.stringify(settleJson));
  assert.equal(settleJson.invoices.length, 1);
  assert.equal(settleJson.invoices[0].id, invJson.invoices[0].id);
  assert.equal(settleJson.invoices[0].invoiceNumber, invJson.invoices[0].invoiceNumber);
  assert.equal(settleJson.invoices[0].cashierId, cashierId);
  assert.equal(settleJson.invoices[0].cashierName, "Shanu");
  assert.equal(settleJson.payments[0].receivedByName, "Riya");
  assert.ok(Number.isFinite(new Date(settleJson.payments[0].receivedAt).getTime()), "payment.receivedAt must be a valid timestamp");

  const dbInvCount = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_invoices WHERE tenant_id=$1 AND session_id=$2", [tenantId, sessId]);
  assert.equal(dbInvCount.rows[0].cnt, 1, "No duplicate invoice may be created on Cashier B retry/settle");

  // 4. Verify GET /api/orders normalized through LanDataAdapter
  const ordersRes = await fetch(`${baseUrl}/api/orders`, { headers: authHeaders });
  const ordersJson = await ordersRes.json();
  const adapter = new LanDataAdapter({ baseUrl });
  const normRev = adapter._normalizeRow(ordersJson.billRevisions.find(r => r.session_id === sessId));
  const normPay = adapter._normalizeRow(ordersJson.payments.find(p => p.session_id === sessId));
  assert.equal(normRev.revisionNumber, 4);
  assert.equal(normRev.revisionStatus, "GENERATED");
  assert.ok(Number.isFinite(new Date(normRev.createdAt).getTime()));
  assert.equal(normPay.receivedByName, "Riya");
  assert.ok(Number.isFinite(new Date(normPay.receivedAt).getTime()));
});
