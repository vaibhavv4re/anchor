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

export async function runSuite3Inventory({ env, seeded }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tables, tenantId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokChef = await loginApi(baseUrl, staff.chef.pin);
  const tokBar = await loginApi(baseUrl, staff.bartender.pin);
  const tokManager = await loginApi(baseUrl, staff.manager.pin);

  const getBal = async (code, loc = null) => {
    const r = loc
      ? await db.query(
          "SELECT quantity::numeric AS qty FROM anchor_local_stock_balances WHERE tenant_id = $1 AND item_code = $2 AND location_code = $3",
          [tenantId, code, loc]
        )
      : await db.query(
          "SELECT quantity::numeric AS qty FROM anchor_local_stock_balances WHERE tenant_id = $1 AND item_code = $2",
          [tenantId, code]
        );
    return r.rowCount ? Number(r.rows[0].qty) : 0;
  };

  const countOps = async (refId) => {
    const r = await db.query(
      "SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_operations WHERE tenant_id = $1 AND reference_id = $2",
      [tenantId, String(refId)]
    );
    return r.rows[0].cnt;
  };

  // 1. Recipe & Bar variant consumption (30 ml pour + 500 ml unit + fractional KG recipe)
  const table7 = tables[6]; // T-07
  step(`Open ${table7.code} and place fractional food + 30ml pour + 500ml beer order`);
  const s7 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table7.id, guestCount: 2 } });
  assert.equal(s7.status, 201);
  const sess7Id = s7.data.session.id;

  const riceBefore = await getBal("RAW-RICE", "LOC-KITCHEN");
  const maltBefore = await getBal("BAR-MALT", "LOC-BAR");
  const beerBefore = await getBal("BAR-BEER", "LOC-BAR");

  const o1 = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sess7Id,
      idempotencyKey: `s3_ord1_${runId}`,
      items: [
        { itemCode: "FOOD-BIRYANI", quantity: 1 },
        { itemCode: "BAR-MALT", variantId: "v30", quantity: 1 },
        { itemCode: "BAR-BEER", variantId: "v500", quantity: 1 }
      ]
    }
  });
  assert.equal(o1.status, 201);
  const kot1 = o1.data.order.tickets.find((t) => t.station === "KITCHEN");
  const bot1 = o1.data.order.tickets.find((t) => t.station === "BAR");

  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${kot1.id}`, { token: tokChef, body: { status: "PREPARING" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${kot1.id}`, { token: tokChef, body: { status: "READY" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${bot1.id}`, { token: tokBar, body: { status: "PREPARING" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "PATCH", `/api/tickets/${bot1.id}`, { token: tokBar, body: { status: "READY" } })).status, 200);

  assert.equal(await getBal("RAW-RICE", "LOC-KITCHEN"), Number((riceBefore - 0.25).toFixed(4)));
  assert.equal(await getBal("BAR-MALT", "LOC-BAR"), Number((maltBefore - 0.03).toFixed(4)));
  assert.equal(await getBal("BAR-BEER", "LOC-BAR"), Number((beerBefore - 0.50).toFixed(4)));

  // 2. Duplicate READY idempotency (concurrent READY calls must not deduct twice)
  step("Verify duplicate concurrent READY calls do not double-deduct stock");
  await Promise.all([
    apiReq(baseUrl, "POST", `/api/production/tickets/${bot1.id}/state`, { token: tokBar, body: { status: "READY" } }),
    apiReq(baseUrl, "POST", `/api/production/tickets/${bot1.id}/state`, { token: tokBar, body: { status: "READY" } })
  ]);
  assert.equal(await getBal("BAR-MALT", "LOC-BAR"), Number((maltBefore - 0.03).toFixed(4)));
  assert.equal(await getBal("BAR-BEER", "LOC-BAR"), Number((beerBefore - 0.50).toFixed(4)));

  // 3. Cancellation & compensating reversal (must restore exact quantity, and repeated cancel must not reverse twice)
  step("Cancel READY KOT and verify compensating reversal restores RAW-RICE without duplicating reversal");
  const cancelKot = await apiReq(baseUrl, "PATCH", `/api/tickets/${kot1.id}`, {
    token: tokManager,
    body: { status: "CANCELLED", reason: "RETURNED" }
  });
  assert.equal(cancelKot.status, 200);
  assert.equal(await getBal("RAW-RICE", "LOC-KITCHEN"), riceBefore, "Reversal did not restore RAW-RICE!");

  // Repeated cancellation attempt
  await apiReq(baseUrl, "PATCH", `/api/tickets/${kot1.id}`, {
    token: tokManager,
    body: { status: "CANCELLED", reason: "RETURNED" }
  });
  assert.equal(await getBal("RAW-RICE", "LOC-KITCHEN"), riceBefore, "Duplicate cancellation reversed stock twice!");

  // 4. Wastage & Approved Adjustment + Idempotent duplicate protection
  step("Post wastage (RAW-RICE) and positive adjustment (BAR-GIN) with idempotency check");
  const wastageKey = `s3_waste_${runId}`;
  const w1 = await apiReq(baseUrl, "POST", "/api/inventory/wastage", {
    token: tokManager,
    body: { itemCode: "RAW-RICE", locationCode: "LOC-KITCHEN", quantity: 0.5, reason: "SPILL", idempotencyKey: wastageKey }
  });
  assert.ok([200, 201].includes(w1.status), `Wastage failed: ${JSON.stringify(w1)}`);
  const wDup = await apiReq(baseUrl, "POST", "/api/inventory/wastage", {
    token: tokManager,
    body: { itemCode: "RAW-RICE", locationCode: "LOC-KITCHEN", quantity: 0.5, reason: "SPILL", idempotencyKey: wastageKey }
  });
  assert.ok([200, 201].includes(wDup.status));
  assert.equal(await getBal("RAW-RICE", "LOC-KITCHEN"), Number((riceBefore - 0.5).toFixed(4)), "Duplicate wastage deducted twice!");

  const ginBefore = await getBal("BAR-GIN", "LOC-BAR");
  const adj1 = await apiReq(baseUrl, "POST", "/api/inventory/adjustments", {
    token: tokManager,
    body: { itemCode: "BAR-GIN", locationCode: "LOC-BAR", quantityDelta: 1.5, uom: "LTR", reason: "FOUND_STOCK", idempotencyKey: `s3_adj_${runId}` }
  });
  assert.ok([200, 201].includes(adj1.status), `Adjustment failed: ${JSON.stringify(adj1)}`);
  assert.equal(await getBal("BAR-GIN", "LOC-BAR"), Number((ginBefore + 1.5).toFixed(4)));

  // 5. Negative-stock BLOCK enforcement (atomic rejection, zero partial ledger mutations)
  step("Verify BLOCK negative-stock policy rejects over-wastage with zero partial ledger mutations");
  const opsBeforeBlock = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_operations WHERE tenant_id = $1", [tenantId])).rows[0].cnt;
  const txnsBeforeBlock = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_transactions WHERE tenant_id = $1", [tenantId])).rows[0].cnt;

  const overWaste = await apiReq(baseUrl, "POST", "/api/inventory/wastage", {
    token: tokManager,
    body: { itemCode: "BAR-GIN", locationCode: "LOC-BAR", quantity: 999, reason: "IMPOSSIBLE_WASTE", idempotencyKey: `s3_block_${runId}` }
  });
  assert.ok([400, 409].includes(overWaste.status), `Expected 400/409 BLOCK rejection, got ${overWaste.status}`);
  assert.equal(await getBal("BAR-GIN", "LOC-BAR"), Number((ginBefore + 1.5).toFixed(4)), "Balance mutated despite BLOCK!");
  const opsAfterBlock = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_operations WHERE tenant_id = $1", [tenantId])).rows[0].cnt;
  const txnsAfterBlock = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_transactions WHERE tenant_id = $1", [tenantId])).rows[0].cnt;
  assert.equal(opsAfterBlock, opsBeforeBlock, "Partial stock operation persisted on rolled-back BLOCK!");
  assert.equal(txnsAfterBlock, txnsBeforeBlock, "Partial stock transaction persisted on rolled-back BLOCK!");

  // 6. Concurrent orders consuming the same SKU (RAW-PANEER)
  step("Fire 2 concurrent orders consuming RAW-PANEER and mark READY simultaneously");
  const table8 = tables[7]; // T-08
  const s8 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table8.id, guestCount: 2 } });
  assert.equal(s8.status, 201);
  const sess8Id = s8.data.session.id;

  const paneerBefore = await getBal("RAW-PANEER", "LOC-KITCHEN");
  const [co1, co2] = await Promise.all([
    apiReq(baseUrl, "POST", "/api/orders", { token: tokCapA, body: { sessionId: sess8Id, idempotencyKey: `s3_cp1_${runId}`, items: [{ itemCode: "FOOD-PANEER", quantity: 1 }] } }),
    apiReq(baseUrl, "POST", "/api/orders", { token: tokCapA, body: { sessionId: sess8Id, idempotencyKey: `s3_cp2_${runId}`, items: [{ itemCode: "FOOD-PANEER", quantity: 1 }] } })
  ]);
  assert.equal(co1.status, 201);
  assert.equal(co2.status, 201);
  const kt1 = co1.data.order.tickets[0];
  const kt2 = co2.data.order.tickets[0];

  await apiReq(baseUrl, "PATCH", `/api/tickets/${kt1.id}`, { token: tokChef, body: { status: "PREPARING" } });
  await apiReq(baseUrl, "PATCH", `/api/tickets/${kt2.id}`, { token: tokChef, body: { status: "PREPARING" } });
  const [rk1, rk2] = await Promise.all([
    apiReq(baseUrl, "PATCH", `/api/tickets/${kt1.id}`, { token: tokChef, body: { status: "READY" } }),
    apiReq(baseUrl, "PATCH", `/api/tickets/${kt2.id}`, { token: tokChef, body: { status: "READY" } })
  ]);
  assert.equal(rk1.status, 200);
  assert.equal(rk2.status, 200);
  assert.equal(await getBal("RAW-PANEER", "LOC-KITCHEN"), Number((paneerBefore - 0.50).toFixed(4)), "Concurrent consumption lost an update!");

  // 7. Reconciliation API & independent ledger verification
  step("Verify /api/inventory/reconciliation reports zero discrepancies");
  const reconRes = await apiReq(baseUrl, "GET", "/api/inventory/reconciliation", { token: tokManager });
  assert.equal(reconRes.status, 200);
  const mismatches = (reconRes.data.balances || reconRes.data.discrepancies || []).filter((r) => Math.abs(Number(r.variance || r.diff || 0)) > 0.0005);
  assert.equal(mismatches.length, 0, `Inventory reconciliation discrepancies found: ${JSON.stringify(mismatches)}`);

  return {
    name: "suite3-inventory",
    status: "PASSED",
    sequence,
    metrics: {
      riceClosingKg: await getBal("RAW-RICE", "LOC-KITCHEN"),
      paneerClosingKg: await getBal("RAW-PANEER", "LOC-KITCHEN"),
      ginClosingLtr: await getBal("BAR-GIN", "LOC-BAR"),
      beerClosingLtr: await getBal("BAR-BEER", "LOC-BAR"),
      opsForOrder1: await countOps(o1.data.order.id)
    }
  };
}
