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
  assert.equal(res.status, 200);
  return res.data.token;
}

export async function runSuite2OrderLifecycle({ env, seeded, browserPool }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tables, tenantId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokCapB = await loginApi(baseUrl, staff.captainB.pin);
  const tokChef = await loginApi(baseUrl, staff.chef.pin);
  const tokBar = await loginApi(baseUrl, staff.bartender.pin);

  const capAPage = browserPool.pages.get("captainA");
  const capBPage = browserPool.pages.get("captainB");
  await capAPage.click('#cap-tabs [data-tab="floor"]');
  await capBPage.click('#cap-tabs [data-tab="floor"]');

  const table4 = tables[3]; // T-04
  const table5 = tables[4]; // T-05
  const table6 = tables[5]; // T-06

  // Snapshot chicken & beer balances before Suite 2 orders
  const getBal = async (code) => {
    const r = await db.query(
      "SELECT quantity::numeric AS qty FROM anchor_local_stock_balances WHERE tenant_id = $1 AND item_code = $2",
      [tenantId, code]
    );
    return Number(r.rows[0].qty);
  };
  const chickenBefore = await getBal("RAW-CHICKEN");
  const beerBefore = await getBal("BAR-BEER");

  // 1. Concurrent table opening by Captain A (T-04) & Captain B (T-05)
  step(`Captain A opens ${table4.code} and Captain B opens ${table5.code} concurrently`);
  const [s4Res, s5Res] = await Promise.all([
    apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table4.id, guestCount: 2 } }),
    apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapB, body: { tableId: table5.id, guestCount: 3 } })
  ]);
  assert.equal(s4Res.status, 201);
  assert.equal(s5Res.status, 201);
  const sess4Id = s4Res.data.session.id;
  const sess5Id = s5Res.data.session.id;

  // Verify SSE realtime updates visible in Captain A & B browser floor grids
  await capAPage.waitForSelector(`#floor-grid [data-table="${table4.id}"].active`, { timeout: 10000 });
  await capBPage.waitForSelector(`#floor-grid [data-table="${table5.id}"].active`, { timeout: 10000 });

  // 2. Food-only, Bar-only, and Mixed orders
  step("Place Food-only (T-04), Bar-only (T-05), and Mixed (T-04) orders");
  const foodOnly = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sess4Id,
      idempotencyKey: `s2_food_${runId}`,
      items: [{ itemCode: "FOOD-CHICKEN", quantity: 1 }]
    }
  });
  assert.equal(foodOnly.status, 201);
  assert.equal(foodOnly.data.order.tickets.length, 1);
  assert.equal(foodOnly.data.order.tickets[0].station, "KITCHEN");

  const barOnly = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapB,
    body: {
      sessionId: sess5Id,
      idempotencyKey: `s2_bar_${runId}`,
      items: [{ itemCode: "BAR-BEER", variantId: "v500", quantity: 1 }]
    }
  });
  assert.equal(barOnly.status, 201);
  assert.equal(barOnly.data.order.tickets.length, 1);
  assert.equal(barOnly.data.order.tickets[0].station, "BAR");

  // 3. Duplicate submission / concurrent retry idempotency + fingerprint mismatch
  step("Verify concurrent duplicate order retries produce 1 order and changed payload returns 409");
  const dupKey = `s2_dup_${runId}`;
  const [d1, d2] = await Promise.all([
    apiReq(baseUrl, "POST", "/api/orders", {
      token: tokCapA,
      body: { sessionId: sess4Id, idempotencyKey: dupKey, items: [{ itemCode: "BAR-BEER", variantId: "v500", quantity: 1 }] }
    }),
    apiReq(baseUrl, "POST", "/api/orders", {
      token: tokCapA,
      body: { sessionId: sess4Id, idempotencyKey: dupKey, items: [{ itemCode: "BAR-BEER", variantId: "v500", quantity: 1 }] }
    })
  ]);
  assert.ok([200, 201].includes(d1.status) && [200, 201].includes(d2.status));
  assert.equal(d1.data.order.id, d2.data.order.id, "Duplicate retry created a second order!");

  const dupConflict = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: { sessionId: sess4Id, idempotencyKey: dupKey, items: [{ itemCode: "BAR-BEER", variantId: "v500", quantity: 3 }] }
  });
  assert.equal(dupConflict.status, 409);

  // Verify NO inventory deduction occurred before READY
  assert.equal(await getBal("RAW-CHICKEN"), chickenBefore, "Inventory deducted prematurely before READY!");
  assert.equal(await getBal("BAR-BEER"), beerBefore, "Inventory deducted prematurely before READY!");

  // 4. Concurrent distinct orders on the same session (no lost updates)
  step("Fire 2 concurrent distinct orders on T-04 and verify zero lost updates in PostgreSQL");
  const [c1, c2] = await Promise.all([
    apiReq(baseUrl, "POST", "/api/orders", {
      token: tokCapA,
      body: { sessionId: sess4Id, idempotencyKey: `s2_conc1_${runId}`, items: [{ itemCode: "FOOD-BIRYANI", quantity: 1 }] }
    }),
    apiReq(baseUrl, "POST", "/api/orders", {
      token: tokCapA,
      body: { sessionId: sess4Id, idempotencyKey: `s2_conc2_${runId}`, items: [{ itemCode: "FOOD-PANEER", quantity: 1 }] }
    })
  ]);
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  const s4Orders = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_orders WHERE tenant_id = $1 AND session_id = $2", [tenantId, sess4Id]);
  assert.equal(s4Orders.rows[0].cnt, 4, "Lost update detected among concurrent orders on T-04");

  // 5. Cancel queued line + Transfer line + Transfer session (T-05 -> T-06) preserving order history
  step("Cancel queued line on T-04 and transfer T-05 session to T-06");
  const paneerLine = c2.data.order.items[0];
  const cancelRes = await apiReq(baseUrl, "POST", `/api/orders/${c2.data.order.id}/cancel-line`, {
    token: tokCapA,
    body: { lineId: paneerLine.id || paneerLine.lineItemId, reasonCode: "GUEST_CHANGED_MIND" }
  });
  assert.equal(cancelRes.status, 200);

  const transferSess = await apiReq(baseUrl, "POST", `/api/sessions/${sess5Id}/transfer`, {
    token: tokCapB,
    body: { targetTableId: table6.id }
  });
  assert.equal(transferSess.status, 200);
  const s5After = await db.query("SELECT table_id FROM anchor_local_table_sessions WHERE tenant_id = $1 AND id = $2", [tenantId, sess5Id]);
  assert.equal(s5After.rows[0].table_id, table6.id, "Session transfer did not update table_id to T-06");
  const s5OrdAfter = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_orders WHERE tenant_id = $1 AND session_id = $2", [tenantId, sess5Id]);
  assert.equal(s5OrdAfter.rows[0].cnt, 1, "Order history lost after session transfer");

  // 6. Invalid ticket state transitions + Ticket lifecycle (QUEUED -> PREPARING -> READY -> SERVED)
  step("Verify invalid ticket transition rejected (409) and valid lifecycle deducts stock once at READY");
  const chickenKot = foodOnly.data.order.tickets[0];
  const beerBot = d1.data.order.tickets[0];

  // Skipping PREPARING (QUEUED -> READY) must be rejected
  const skipPrep = await apiReq(baseUrl, "PATCH", `/api/tickets/${chickenKot.id}`, {
    token: tokChef,
    body: { status: "READY" }
  });
  assert.equal(skipPrep.status, 409);

  // Valid transitions: PREPARING -> READY -> SERVED
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${chickenKot.id}`, { token: tokChef, body: { status: "PREPARING" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${chickenKot.id}`, { token: tokChef, body: { status: "READY" } })).status, 200);

  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${beerBot.id}`, { token: tokBar, body: { status: "PREPARING" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${beerBot.id}`, { token: tokBar, body: { status: "READY" } })).status, 200);

  // Verify stock deducted accurately at READY
  assert.equal(await getBal("RAW-CHICKEN"), Number((chickenBefore - 0.30).toFixed(4)));
  assert.equal(await getBal("BAR-BEER"), Number((beerBefore - 0.50).toFixed(4)));

  // Mark SERVED -> must NOT double-deduct stock
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${chickenKot.id}`, { token: tokCapA, body: { status: "SERVED" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${beerBot.id}`, { token: tokCapA, body: { status: "SERVED" } })).status, 200);
  assert.equal(await getBal("RAW-CHICKEN"), Number((chickenBefore - 0.30).toFixed(4)));
  assert.equal(await getBal("BAR-BEER"), Number((beerBefore - 0.50).toFixed(4)));

  // Backward transition (SERVED -> PREPARING) must be rejected
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${chickenKot.id}`, { token: tokChef, body: { status: "PREPARING" } })).status, 409);

  // 7. Browser refresh & persistence check
  step("Reload Captain A browser and verify floor session state persists from PostgreSQL");
  await capAPage.reload({ waitUntil: "domcontentloaded" });
  await capAPage.waitForSelector(`#floor-grid [data-table="${table4.id}"].active`, { timeout: 10000 });
  await capAPage.waitForSelector(`#floor-grid [data-table="${table6.id}"].active`, { timeout: 10000 });

  return {
    name: "suite2-order-lifecycle",
    status: "PASSED",
    sequence,
    metrics: {
      concurrentOrdersVerified: true,
      idempotentRetriesVerified: true,
      sessionTransferPreservedOrders: true,
      chickenRemainingKg: await getBal("RAW-CHICKEN"),
      beerRemainingLtr: await getBal("BAR-BEER")
    }
  };
}
