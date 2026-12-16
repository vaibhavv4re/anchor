import assert from "node:assert/strict";

async function apiReq(baseUrl, method, path, { token = null, body = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {})
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function loginApi(baseUrl, pin) {
  const res = await apiReq(baseUrl, "POST", "/api/auth/login", { body: { pin } });
  assert.equal(res.status, 200, `Expected 200 login for PIN, got ${res.status}`);
  return res.data.token;
}

export async function runSuite1AuthRbac({ env, seeded }) {
  const { baseUrl, database: db } = env;
  const { staff, tables, tenantId, registerId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  // 1. Authenticate each role via /api/auth/login
  step("Authenticate Captain A, Captain B, Chef, Bartender, Cashier, and Manager");
  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokCapB = await loginApi(baseUrl, staff.captainB.pin);
  const tokChef = await loginApi(baseUrl, staff.chef.pin);
  const tokBar = await loginApi(baseUrl, staff.bartender.pin);
  const tokCashier = await loginApi(baseUrl, staff.cashier.pin);
  const tokManager = await loginApi(baseUrl, staff.manager.pin);

  // 2. Unauthenticated & invalid/revoked token checks (401)
  step("Verify unauthenticated and invalid Bearer requests fail closed with 401");
  assert.equal((await apiReq(baseUrl, "GET", "/api/floor")).status, 401);
  assert.equal((await apiReq(baseUrl, "GET", "/api/floor", { token: "invalid-tok-123" })).status, 401);
  assert.equal((await apiReq(baseUrl, "POST", "/api/orders", { body: {} })).status, 401);

  const disposableTok = await loginApi(baseUrl, staff.captainB.pin);
  assert.equal((await apiReq(baseUrl, "POST", "/api/auth/logout", { token: disposableTok })).status, 200);
  assert.equal((await apiReq(baseUrl, "GET", "/api/me", { token: disposableTok })).status, 401);

  // 3. Setup an active table session (T-03) and combined Food+Bar order by Captain A
  const table3 = tables[2];
  step(`Captain A opens session on ${table3.code} and places Food+Bar order`);
  const sessRes = await apiReq(baseUrl, "POST", "/api/sessions", {
    token: tokCapA,
    body: { tableId: table3.id, guestCount: 2 }
  });
  assert.equal(sessRes.status, 201);
  const sessionId = sessRes.data.session.id;

  const ordRes = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId,
      idempotencyKey: `rbac_ord_${env.runId}`,
      items: [
        { itemCode: "FOOD-PANEER", quantity: 1 },
        { itemCode: "BAR-MALT", variantId: "v60", quantity: 1 }
      ]
    }
  });
  assert.equal(ordRes.status, 201);
  const tickets = ordRes.data.order?.tickets || [];
  const kot = tickets.find((t) => t.station === "KITCHEN");
  const bot = tickets.find((t) => t.station === "BAR");
  assert.ok(kot && bot, "Expected both KOT and BOT tickets");

  // Snapshot DB counts before unauthorized mutation attempts
  const countTables = async () => {
    const tablesToCheck = [
      "anchor_local_settlements",
      "anchor_local_stock_adjustments",
      "anchor_local_stock_operations",
      "anchor_local_cash_registers",
      "anchor_local_retail_sales",
      "anchor_local_invoices"
    ];
    const counts = {};
    for (const tbl of tablesToCheck) {
      const r = await db.query(`SELECT COUNT(*)::int AS cnt FROM "${tbl}" WHERE tenant_id = $1`, [tenantId]);
      counts[tbl] = r.rows[0].cnt;
    }
    return counts;
  };
  const beforeCounts = await countTables();

  // 4. Captain A / Captain B boundaries: Captains cannot settle, close bills, or mutate inventory/registers
  step("Verify Captains cannot settle bills, adjust inventory, or close registers (403)");
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/sessions/${sessionId}/settle`, {
      token: tokCapB,
      body: { idempotencyKey: `unauth_settle_${env.runId}`, registerId, entries: [{ paymentMethod: "CASH", amount: 100 }] }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", "/api/collections/stock_adjustments", {
      token: tokCapA,
      body: { id: "adj-unauth-1", item_code: "RAW-PANEER", quantity: 5 }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", "/api/inventory/adjustments", {
      token: tokCapB,
      body: { itemCode: "RAW-PANEER", locationCode: "LOC-KITCHEN", quantity: 5, reason: "TEST" }
    })).status,
    403
  );

  // 5. Kitchen cannot perform Cashier operations (403)
  step("Verify Kitchen cannot perform Cashier operations (403)");
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/sessions/${sessionId}/settle`, {
      token: tokChef,
      body: { idempotencyKey: `chef_settle_${env.runId}`, registerId, entries: [{ paymentMethod: "CASH", amount: 100 }] }
    })).status,
    403
  );
  assert.equal((await apiReq(baseUrl, "GET", "/api/reports/cashier", { token: tokChef })).status, 403);
  assert.equal(
    (await apiReq(baseUrl, "POST", "/api/collections/retail_sales", {
      token: tokChef,
      body: { id: "rs-unauth-1", total: 100 }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", "/api/print-jobs/receipt", {
      token: tokChef,
      body: { sessionId }
    })).status,
    403
  );

  // 6. Bar vs Kitchen station isolation (403)
  step("Verify Bar cannot transition KITCHEN ticket and Kitchen cannot transition BAR ticket (403)");
  assert.equal(
    (await apiReq(baseUrl, "PATCH", `/api/tickets/${kot.id}`, {
      token: tokBar,
      body: { status: "PREPARING" }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/production/tickets/${kot.id}/state`, {
      token: tokBar,
      body: { status: "PREPARING" }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "PATCH", `/api/tickets/${bot.id}`, {
      token: tokChef,
      body: { status: "PREPARING" }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/production/tickets/${bot.id}/state`, {
      token: tokChef,
      body: { status: "PREPARING" }
    })).status,
    403
  );

  // 7. Cashier cannot modify inventory or order/kitchen states (403)
  step("Verify Cashier cannot modify inventory or transition Kitchen/Bar tickets (403)");
  assert.equal(
    (await apiReq(baseUrl, "POST", "/api/collections/stock_adjustments", {
      token: tokCashier,
      body: { id: "adj-cash-1", item_code: "RAW-PANEER", quantity: -5 }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", "/api/inventory/wastage", {
      token: tokCashier,
      body: { itemCode: "RAW-PANEER", locationCode: "LOC-KITCHEN", quantity: 1, reason: "SPILL" }
    })).status,
    403
  );
  assert.equal(
    (await apiReq(baseUrl, "PATCH", `/api/tickets/${kot.id}`, {
      token: tokCashier,
      body: { status: "PREPARING" }
    })).status,
    403
  );

  // 8. Manager permissions work as intended (200)
  step("Verify Manager can access cashier reports, sync status, inventory reconciliation, and printers (200)");
  assert.equal((await apiReq(baseUrl, "GET", "/api/reports/cashier", { token: tokManager })).status, 200);
  assert.equal((await apiReq(baseUrl, "GET", "/api/sync/status", { token: tokManager })).status, 200);
  assert.equal((await apiReq(baseUrl, "GET", "/api/inventory/reconciliation", { token: tokManager })).status, 200);
  assert.equal((await apiReq(baseUrl, "GET", "/api/printers", { token: tokManager })).status, 200);

  // 9. Verify ZERO PostgreSQL mutations occurred from all rejected 401/403 attempts
  step("Verify unauthorized requests did not mutate PostgreSQL tables");
  const afterCounts = await countTables();
  assert.deepEqual(afterCounts, beforeCounts, "Unauthorized 401/403 requests mutated database records!");

  // Verify ticket statuses remained QUEUED in PostgreSQL
  const tkCheck = await db.query(
    "SELECT id, status FROM anchor_local_tickets WHERE tenant_id = $1 AND id = ANY($2)",
    [tenantId, [kot.id, bot.id]]
  );
  for (const row of tkCheck.rows) {
    assert.equal(row.status, "QUEUED", `Ticket ${row.id} mutated to ${row.status} despite 403!`);
  }

  return {
    name: "suite1-auth-rbac",
    status: "PASSED",
    sequence,
    metrics: {
      verifiedUnauthenticated401: true,
      verifiedStationIsolation403: true,
      verifiedRoleBoundaries403: true,
      verifiedZeroDbMutation: true
    }
  };
}
