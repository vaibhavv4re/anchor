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

export async function runSuite7Printing({ env, seeded, printAgent }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tables, tenantId, registerId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokCashier = await loginApi(baseUrl, staff.cashier.pin);
  const tokManager = await loginApi(baseUrl, staff.manager.pin);

  // Drain any prior pending jobs first so Suite 7 starts with an empty queue
  await printAgent.authenticate();
  await printAgent.heartbeat();
  await printAgent.drainPending({ ackStatus: "SPOOLER_ACCEPTED" });

  // 1. Place Food + Bar order on T-01 (closed in smoke-shift, available now) -> KOT + BOT queued
  const table1 = tables[0];
  step(`Open ${table1.code}, place Food+Bar order, and verify KOT + BOT station routing`);
  const s1 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table1.id, guestCount: 2 } });
  assert.equal(s1.status, 201);
  const sessId = s1.data.session.id;

  const ord1 = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sessId,
      idempotencyKey: `s7_o1_${runId}`,
      items: [{ itemCode: "FOOD-PANEER", quantity: 1 }, { itemCode: "BAR-MALT", variantId: "v30", quantity: 1 }]
    }
  });
  assert.equal(ord1.status, 201);

  // Add second order to same session -> revision-aware idempotency must queue new KOT without colliding
  step("Add second order to same session and verify revision-aware KOT creation");
  const ord2 = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sessId,
      idempotencyKey: `s7_o2_${runId}`,
      items: [{ itemCode: "FOOD-CHICKEN", quantity: 1 }]
    }
  });
  assert.equal(ord2.status, 201);

  // 2. Agent claims jobs & crashes before ack -> DISPATCHED with lease; no silent auto-requeue
  step("Simulate agent crash after claim and verify expired lease does not silently duplicate print");
  const crashedClaim = await printAgent.drainPending({ simulateCrash: true });
  assert.ok(crashedClaim.claimed.length >= 3, `Expected >=3 jobs (KOT1, BOT1, KOT2), got ${crashedClaim.claimed.length}`);

  // Second immediate claim must return 0 jobs while leased
  const immediateRetry = await printAgent.drainPending({ simulateCrash: true });
  assert.equal(immediateRetry.claimed.length, 0, "Leased jobs were double-claimed!");

  // Expire lease in PostgreSQL -> still must NOT silently revert to QUEUED
  const claimedIds = crashedClaim.claimed.map((j) => j.id);
  await db.query(
    "UPDATE anchor_local_print_jobs SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE tenant_id = $1 AND id = ANY($2)",
    [tenantId, claimedIds]
  );
  const afterExpiry = await printAgent.drainPending({ simulateCrash: true });
  assert.equal(afterExpiry.claimed.length, 0, "Expired lease silently returned potentially-printed job to QUEUED!");

  // 3. Failure handling: mark job 1 FAILED (PAPER_OUT), job 2 OUTCOME_UNCERTAIN, then operator retry -> PRINTED
  step("Ack FAILED (PAPER_OUT) and OUTCOME_UNCERTAIN, verify RBAC on retry, then operator retry -> PRINTED");
  const devAuth = await apiReq(baseUrl, "POST", "/api/print-agents/auth", {
    body: { deviceId: seeded.printAgent.deviceId, deviceSecret: seeded.printAgent.deviceSecret, agentVersion: "1.0.0" }
  });
  const devToken = devAuth.data.token;

  const jobFail = crashedClaim.claimed[0];
  const jobUncertain = crashedClaim.claimed[1];
  const jobOk = crashedClaim.claimed[2];

  assert.equal((await apiReq(baseUrl, "POST", `/api/print-jobs/${jobFail.id}/ack`, { token: devToken, body: { status: "FAILED", error: "PAPER_OUT" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "POST", `/api/print-jobs/${jobUncertain.id}/ack`, { token: devToken, body: { status: "OUTCOME_UNCERTAIN", error: "USB_DISCONNECT" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "POST", `/api/print-jobs/${jobOk.id}/ack`, { token: devToken, body: { status: "PRINTED" } })).status, 200);

  // Waiter cannot retry or reprint (403)
  assert.equal((await apiReq(baseUrl, "POST", `/api/print-jobs/${jobFail.id}/retry`, { token: tokCapA, body: { reason: "RETRY" } })).status, 403);
  assert.equal((await apiReq(baseUrl, "POST", "/api/print-jobs/reprint", { token: tokCapA, body: { orderId: ord1.data.order.id } })).status, 403);

  // Manager explicitly retries FAILED & OUTCOME_UNCERTAIN jobs
  assert.equal((await apiReq(baseUrl, "POST", `/api/print-jobs/${jobFail.id}/retry`, { token: tokManager, body: { reason: "PAPER_RELOADED" } })).status, 200);
  assert.equal((await apiReq(baseUrl, "POST", `/api/print-jobs/${jobUncertain.id}/retry`, { token: tokManager, body: { reason: "CONFIRMED_NOT_PRINTED" } })).status, 200);

  const recovered = await printAgent.drainPending({ ackStatus: "PRINTED" });
  assert.equal(recovered.acked.length, 2, "Expected both retried jobs to be claimed and acked PRINTED");

  // 4. Cashier settlement auto-enqueues receipt + repeated receipt request does not duplicate settlement
  step("Settle T-01, verify receipt job printed, and verify /api/print-jobs/receipt does not duplicate settlement");
  const bill = await apiReq(baseUrl, "GET", `/api/sessions/${sessId}/bill?serviceCharge=true`, { token: tokCashier });
  const payable = Number(bill.data.taxResult.grandTotalPayable);
  const settle = await apiReq(baseUrl, "POST", `/api/sessions/${sessId}/settle`, {
    token: tokCashier,
    body: { idempotencyKey: `s7_set_${runId}`, closeSession: true, registerId, entries: [{ paymentMethod: "CASH", amount: payable }] }
  });
  assert.equal(settle.status, 201);

  const receiptDrain = await printAgent.drainPending({ ackStatus: "PRINTED" });
  assert.equal(receiptDrain.acked.length, 1);
  assert.equal(receiptDrain.acked[0].station, "CASHIER");

  const stCountBefore = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE tenant_id = $1 AND session_id = $2", [tenantId, sessId])).rows[0].cnt;
  const rcptReprint = await apiReq(baseUrl, "POST", "/api/print-jobs/receipt", {
    token: tokCashier,
    body: { settlementId: settle.data.settlementId, forceFallback: false }
  });
  assert.ok([200, 201].includes(rcptReprint.status));
  const stCountAfter = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE tenant_id = $1 AND session_id = $2", [tenantId, sessId])).rows[0].cnt;
  assert.equal(stCountAfter, stCountBefore, "Receipt reprint duplicated financial settlement!");

  // Drain any reprint receipt job
  await printAgent.drainPending({ ackStatus: "PRINTED" });

  return {
    name: "suite7-printing",
    status: "PASSED",
    sequence,
    metrics: {
      crashedClaimCount: crashedClaim.claimed.length,
      recoveredRetriedCount: recovered.acked.length,
      receiptPrintedCount: receiptDrain.acked.length
    }
  };
}
