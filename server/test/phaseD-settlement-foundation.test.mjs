import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";

test("Phase D (D-04 & D-01, PostgreSQL 16 isolated schema): register integrity, single/multi-tender settle, round-off, idempotency, stale close protection, and receipt fallback", async (t) => {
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
  const schemaName = `cert_pd_${suffix}`;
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

  const tenantId = `tenant_pd_${suffix}`;
  const cashierId = `cashier_pd_${suffix}`;
  const areaId = `area_pd_${suffix}`;
  const table1Id = `tbl1_pd_${suffix}`;
  const table2Id = `tbl2_pd_${suffix}`;
  const sess1Id = `sess1_pd_${suffix}`;
  const sess2Id = `sess2_pd_${suffix}`;
  const issued = issueToken();

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Phase D Test', 'Phase D LLP')", [tenantId]);
  await db.query(
    "INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1, $2, 'Cashier PD', 'role-cashier', 'cashier', 'scrypt$00$00', 'ACTIVE')",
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
    `INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number, status)
     VALUES ($1, $3, $4, 'T-D1', 71, 'OCCUPIED'), ($2, $3, $4, 'T-D2', 72, 'OCCUPIED')`,
    [table1Id, table2Id, tenantId, areaId]
  );
  await db.query(
    `INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, pricing_mode, status, bill_status, opened_by)
     VALUES ($1, $3, $4, 'T-D1', 71, 'AC', 'OCCUPIED', 'UNBILLED', $6),
            ($2, $3, $5, 'T-D2', 72, 'AC', 'OCCUPIED', 'UNBILLED', $6)`,
    [sess1Id, sess2Id, tenantId, table1Id, table2Id, cashierId]
  );

  // Tax config: 5% GST food (default), item price 810.71 + 5% = 851.2455 -> 851.25 -> ceiling 852.00
  await db.query(
    `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, routing, tax_profile, lifecycle_status, availability_status)
     VALUES ($1, $2, 'FOOD-D1', 'Truffle Pasta', 'MAIN', 810.71, 'KITCHEN_LINE', 'GST_5', 'ACTIVE', 'AVAILABLE')`,
    [randomUUID(), tenantId]
  );

  // Insert orders directly for sess1 and sess2 (with includeServiceCharge=false so exact total is 851.25 -> 852.00)
  const makeOrder = async (sessId, ordId) => {
    const items = [{ id: randomUUID(), lineNumber: 1, itemCode: "FOOD-D1", itemName: "Truffle Pasta", category: "MAIN", taxProfile: "GST_5", quantity: 1, unitPrice: 810.71, routing: "KITCHEN_LINE" }];
    await db.query(
      `INSERT INTO anchor_local_orders (id, tenant_id, session_id, order_number, order_status, created_by, idempotency_key, request_hash, payload, subtotal)
       VALUES ($1, $2, $3, $4, 'CONFIRMED', $5, $6, 'h', $7::jsonb, 810.71)`,
      [ordId, tenantId, sessId, `ORD-${ordId}`, cashierId, `k_${ordId}`, JSON.stringify({ id: ordId, items })]
    );
  };
  await makeOrder(sess1Id, `ord1_${suffix}`);
  await makeOrder(sess2Id, `ord2_${suffix}`);

  const server = createHttpServer({ database: db, config: { host: "127.0.0.1", port: 0, appVersion: "test" } });
  const baseUrl = await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const authHeaders = { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" };

  // 1. D-04: Open CASHIER-01 (RESTAURANT) via /api/registers with openingBalance=500
  const regOpenRes = await fetch(`${baseUrl}/api/registers`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      id: `reg_cashier_${suffix}`,
      registerId: "CASHIER-01",
      businessUnit: "RESTAURANT",
      status: "OPEN",
      openingBalance: 500,
      expectedClosing: 500
    })
  });
  assert.equal(regOpenRes.status, 201);

  // 2. D-01: Single-tender CASH settlement with round-off (851.25 -> 852.00) & receipt fallback (no printer configured)
  const k1 = `settle_s1_${suffix}`;
  const s1Res = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: k1,
      entries: [{ paymentMethod: "CASH", amount: 852 }],
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  const s1 = await s1Res.json();
  assert.equal(s1Res.status, 201, JSON.stringify(s1));
  assert.equal(s1.grandTotalPayable, 852);
  assert.ok(s1.roundOffAmount > 0);
  assert.equal(s1.receiptPrint.fallbackToBrowser, true);

  // Duplicate retry -> 200 replayed, no duplicate settlement
  const s1ReplayRes = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: k1,
      entries: [{ paymentMethod: "CASH", amount: 852 }],
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  const s1Replay = await s1ReplayRes.json();
  assert.equal(s1ReplayRes.status, 200);
  assert.equal(s1Replay.replayed, true);
  assert.equal(s1Replay.settlementId, s1.settlementId);

  // Conflicting idempotency payload -> 409
  const s1ConflictRes = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: k1,
      entries: [{ paymentMethod: "UPI", amount: 852 }],
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  assert.equal(s1ConflictRes.status, 409);

  // 3. D-01: Multi-tender settlement (CASH 300 + UPI 300 + CARD 252 = 852) -> only CASH 300 hits register cash_in!
  const k2 = `settle_s2_${suffix}`;
  const s2Res = await fetch(`${baseUrl}/api/sessions/${sess2Id}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      idempotencyKey: k2,
      entries: [
        { paymentMethod: "CASH", amount: 300 },
        { paymentMethod: "UPI", amount: 300, referenceNo: "UPI-123" },
        { paymentMethod: "CARD", amount: 252, referenceNo: "CARD-456" }
      ],
      includeServiceCharge: false,
      registerId: "CASHIER-01"
    })
  });
  const s2 = await s2Res.json();
  assert.equal(s2Res.status, 201, JSON.stringify(s2));

  // Verify SQL reconciliation: Settlement payable == Allocations == Collected + Round-off
  const allocCheck = await db.query(
    `SELECT s.id, s.grand_total_payable, COALESCE(SUM(a.allocated_amount), 0)::numeric(12,2) AS alloc_sum
     FROM anchor_local_settlements s
     LEFT JOIN anchor_local_payment_allocations a ON a.settlement_id = s.id AND a.tenant_id = s.tenant_id
     WHERE s.tenant_id = $1
     GROUP BY s.id, s.grand_total_payable`,
    [tenantId]
  );
  assert.equal(allocCheck.rowCount, 2);
  for (const row of allocCheck.rows) {
    assert.equal(Number(row.grand_total_payable), Number(row.alloc_sum));
  }

  // Verify register cash_in = 852 + 300 = 1152 (NOT 852 + 852), expected_closing = 500 + 1152 = 1652
  const regRow = await db.query("SELECT cash_in, expected_closing FROM anchor_local_cash_registers WHERE tenant_id=$1 AND register_id='CASHIER-01'", [tenantId]);
  assert.equal(Number(regRow.rows[0].cash_in), 1152);
  assert.equal(Number(regRow.rows[0].expected_closing), 1652);

  // 4. D-04: Close register with deliberately stale client cashIn=0, expectedClosing=500 -> server preserves 1152 & 1652!
  const regCloseRes = await fetch(`${baseUrl}/api/registers/reg_cashier_${suffix}`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({
      status: "CLOSED",
      cashIn: 0,
      expectedClosing: 500,
      physicalClosing: 1650,
      varianceReason: "₹2 coin short"
    })
  });
  const closedReg = await regCloseRes.json();
  assert.equal(regCloseRes.status, 200);
  assert.equal(closedReg.register.cashIn, 1152);
  assert.equal(closedReg.register.expectedClosing, 1652);
  assert.equal(closedReg.register.physicalClosing, 1650);
  assert.equal(closedReg.register.variance, -2);

  // 5. D-01: Configure CASHIER printer and retry receipt print without duplicating settlement
  await db.query(
    `INSERT INTO anchor_local_printers (id, tenant_id, name, station, transport, target, auto_print, enabled)
     VALUES ($1, $2, 'Cashier TCP', 'CASHIER', 'RAW_TCP_9100', '127.0.0.1:1', TRUE, TRUE)`,
    [randomUUID(), tenantId]
  );
  const receiptRetryRes = await fetch(`${baseUrl}/api/print-jobs/receipt`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ settlementId: s1.settlementId })
  });
  assert.ok(receiptRetryRes.status === 200 || receiptRetryRes.status === 201);
  const settCount = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE tenant_id=$1", [tenantId]);
  assert.equal(settCount.rows[0].cnt, 2);

  // 6. Pre-issued invoice (via POST /api/invoices) settled via POST /api/sessions/:id/settle must reuse invoice without 23505
  const tbl3Id = `tbl3_pd_${suffix}`;
  const sess3Id = `sess3_pd_${suffix}`;
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number, status) VALUES ($1,$2,$3,'T-D3',73,'OCCUPIED')", [tbl3Id, tenantId, areaId]);
  await db.query("INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, pricing_mode, status, bill_status, opened_by) VALUES ($1,$2,$3,'T-D3',73,'AC','BILL_GENERATED','GENERATED',$4)", [sess3Id, tenantId, tbl3Id, cashierId]);
  await makeOrder(sess3Id, `ord3_${suffix}`);
  const preInvRes = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: sess3Id, includeServiceCharge: false })
  });
  assert.equal(preInvRes.status, 201);
  const preInv = await preInvRes.json();
  assert.equal(preInv.invoice.billClass, "FOOD");
  assert.match(preInv.invoice.invoiceNumber, /^INV\//);
  const s3Res = await fetch(`${baseUrl}/api/sessions/${sess3Id}/settle`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ idempotencyKey: `settle_s3_${suffix}`, entries: [{ paymentMethod: "UPI", amount: 852 }], includeServiceCharge: false })
  });
  const s3 = await s3Res.json();
  assert.equal(s3Res.status, 201, JSON.stringify(s3));
  assert.equal(s3.invoices[0].id, preInv.invoice.id);
  assert.equal(s3.invoices[0].invoiceNumber, preInv.invoice.invoiceNumber);
});
