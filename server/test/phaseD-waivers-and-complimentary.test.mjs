import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";

test("Phase D (D-03, PostgreSQL 16 isolated schema): full waiver, partial+waiver, complimentary, missing reason, idempotency, and register exclusion", async (t) => {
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
  const schemaName = `cert_pd3_${suffix}`;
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

  const tenantId = `tenant_pd3_${suffix}`;
  const cashierId = `cashier_pd3_${suffix}`;
  const areaId = `area_pd3_${suffix}`;
  const issued = issueToken();

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Phase D3 Test', 'Phase D3 LLP')", [tenantId]);
  await db.query(
    "INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1, $2, 'Cashier D3', 'role-cashier', 'cashier', 'scrypt$00$00', 'ACTIVE')",
    [cashierId, tenantId]
  );
  await db.query(
    "INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours')",
    [randomUUID(), tenantId, cashierId, issued.hash]
  );
  await db.query(
    "INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type, pricing_mode) VALUES ($1, $2, 'MAIN', 'Main', 'DINING', 'AC')",
    [areaId, tenantId]
  );
  await db.query(
    `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, routing, tax_profile, lifecycle_status, availability_status)
     VALUES ($1, $2, 'FOOD-D3', 'Truffle Pasta', 'MAIN', 810.71, 'KITCHEN_LINE', 'GST_5', 'ACTIVE', 'AVAILABLE')`,
    [randomUUID(), tenantId]
  );

  const sessions = [];
  for (let i = 1; i <= 3; i++) {
    const tblId = `tbl_${i}_${suffix}`;
    const sessId = `sess_${i}_${suffix}`;
    const ordId = `ord_${i}_${suffix}`;
    sessions.push(sessId);
    await db.query(
      "INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number, status) VALUES ($1, $2, $3, $4, $5, 'OCCUPIED')",
      [tblId, tenantId, areaId, `T-D3-${i}`, 60 + i]
    );
    await db.query(
      "INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, pricing_mode, status, bill_status, opened_by) VALUES ($1, $2, $3, $4, $5, 'AC', 'OCCUPIED', 'UNBILLED', $6)",
      [sessId, tenantId, tblId, `T-D3-${i}`, 60 + i, cashierId]
    );
    const items = [{ id: randomUUID(), lineNumber: 1, itemCode: "FOOD-D3", itemName: "Truffle Pasta", category: "MAIN", taxProfile: "GST_5", quantity: 1, unitPrice: 810.71, routing: "KITCHEN_LINE" }];
    await db.query(
      "INSERT INTO anchor_local_orders (id, tenant_id, session_id, order_number, order_status, created_by, idempotency_key, request_hash, payload, subtotal) VALUES ($1, $2, $3, $4, 'CONFIRMED', $5, $6, 'h', $7::jsonb, 810.71)",
      [ordId, tenantId, sessId, `ORD-${i}`, cashierId, `k_${ordId}`, JSON.stringify({ id: ordId, items })]
    );
  }

  const server = createHttpServer({ database: db, config: { host: "127.0.0.1", port: 0, appVersion: "test" } });
  const baseUrl = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const authHeaders = { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" };

  // Open CASHIER-01 with ₹500
  const regRes = await fetch(`${baseUrl}/api/registers`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ id: `reg_d3_${suffix}`, registerId: "CASHIER-01", businessUnit: "RESTAURANT", status: "OPEN", openingBalance: 500, expectedClosing: 500 })
  });
  assert.equal(regRes.status, 201);

  // 1. Missing waiver reason -> 400
  const missingReasonRes = await fetch(`${baseUrl}/api/sessions/${sessions[0]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: `d3_bad_${suffix}`,
      settlementType: "SETTLED_WITH_WAIVER",
      entries: [],
      waiver: { waiveRemaining: true, reason: "   " },
      includeServiceCharge: false
    })
  });
  assert.equal(missingReasonRes.status, 400);

  // 2. Full waiver on session 1 (₹852 payable, ₹0 collected, ₹852 waived)
  const kFullWaiver = `d3_fullw_${suffix}`;
  const fullWaiverRes = await fetch(`${baseUrl}/api/sessions/${sessions[0]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: kFullWaiver,
      settlementType: "SETTLED_WITH_WAIVER",
      entries: [],
      waiver: { waiveRemaining: true, reason: "VIP guest service recovery" },
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  const fw = await fullWaiverRes.json();
  assert.equal(fullWaiverRes.status, 201, JSON.stringify(fw));
  assert.equal(fw.settlementType, "SETTLED_WITH_WAIVER");
  assert.equal(fw.grandTotalPayable, 852);
  assert.equal(fw.waivedAmount, 852);
  assert.equal(fw.payments.length, 0);
  assert.equal(fw.allocations.length, 0);

  // 3. Partial collection (CASH 300 + UPI 200 = 500) + waiver (352) on session 2 -> Payable (852) = Collected (500) + Waived (352)
  const kPartialWaiver = `d3_partw_${suffix}`;
  const partWaiverRes = await fetch(`${baseUrl}/api/sessions/${sessions[1]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: kPartialWaiver,
      settlementType: "SETTLED_WITH_WAIVER",
      entries: [
        { paymentMethod: "CASH", amount: 300 },
        { paymentMethod: "UPI", amount: 200, referenceNo: "UPI-D3" }
      ],
      waiver: { waiveRemaining: true, reason: "Delayed main course" },
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  const pw = await partWaiverRes.json();
  assert.equal(partWaiverRes.status, 201, JSON.stringify(pw));
  assert.equal(pw.grandTotalPayable, 852);
  assert.equal(pw.waivedAmount, 352);
  assert.equal(pw.payments.length, 2);

  // Duplicate retry -> 200 replayed; Conflicting retry (changed waiver reason) -> 409
  const pwReplay = await fetch(`${baseUrl}/api/sessions/${sessions[1]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: kPartialWaiver,
      settlementType: "SETTLED_WITH_WAIVER",
      entries: [
        { paymentMethod: "CASH", amount: 300 },
        { paymentMethod: "UPI", amount: 200, referenceNo: "UPI-D3" }
      ],
      waiver: { waiveRemaining: true, reason: "Delayed main course" },
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  assert.equal(pwReplay.status, 200);
  const pwReplayJson = await pwReplay.json();
  assert.equal(pwReplayJson.replayed, true);

  const pwConflict = await fetch(`${baseUrl}/api/sessions/${sessions[1]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: kPartialWaiver,
      settlementType: "SETTLED_WITH_WAIVER",
      entries: [
        { paymentMethod: "CASH", amount: 300 },
        { paymentMethod: "UPI", amount: 200, referenceNo: "UPI-D3" }
      ],
      waiver: { waiveRemaining: true, reason: "Different reason" },
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  assert.equal(pwConflict.status, 409);

  // 4. Complimentary bill on session 3 (must reject payments if supplied, succeed with 0 payments)
  const compBadRes = await fetch(`${baseUrl}/api/sessions/${sessions[2]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: `d3_compbad_${suffix}`,
      settlementType: "COMPLIMENTARY",
      entries: [{ paymentMethod: "CASH", amount: 100 }],
      complimentaryReason: "Owner table",
      includeServiceCharge: false
    })
  });
  assert.equal(compBadRes.status, 400);

  const compRes = await fetch(`${baseUrl}/api/sessions/${sessions[2]}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: `d3_comp_${suffix}`,
      settlementType: "COMPLIMENTARY",
      entries: [],
      complimentaryReason: "Owner family table",
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  const comp = await compRes.json();
  assert.equal(compRes.status, 201, JSON.stringify(comp));
  assert.equal(comp.settlementType, "COMPLIMENTARY");
  assert.equal(comp.complimentaryAmount, 852);
  assert.equal(comp.payments.length, 0);
  assert.equal(comp.invoices.length, 1);

  // 5. Verify register cash_in = 300 ONLY (excludes 852 full waiver, 352 partial waiver, 200 UPI, and 852 complimentary)
  const regRow = await db.query("SELECT cash_in, expected_closing FROM anchor_local_cash_registers WHERE tenant_id=$1 AND register_id='CASHIER-01'", [tenantId]);
  assert.equal(Number(regRow.rows[0].cash_in), 300);
  assert.equal(Number(regRow.rows[0].expected_closing), 800);

  // 6. Verify waivers, audit events, and invoice totals reconcile
  const waiverRows = await db.query("SELECT amount, data->>'reason' AS reason FROM anchor_local_commercial_waivers WHERE tenant_id=$1 ORDER BY amount DESC", [tenantId]);
  assert.equal(waiverRows.rowCount, 2);
  assert.equal(Number(waiverRows.rows[0].amount), 852);
  assert.equal(Number(waiverRows.rows[1].amount), 352);

  const auditRows = await db.query("SELECT action FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
  const actions = auditRows.rows.map(r => r.action);
  assert.ok(actions.includes("COMMERCIAL_WAIVER_RECORDED"));
  assert.ok(actions.includes("COMPLIMENTARY_SETTLED"));
});
