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

const toPaise = (v) => Math.round(Number(v || 0) * 100);

export async function runSuite5CashRegister({ env, seeded }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tables, tenantId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokCashier = await loginApi(baseUrl, staff.cashier.pin);
  const tokManager = await loginApi(baseUrl, staff.manager.pin);

  // 1. Open a fresh cashier shift register for Suite 5 reporting & closure tests
  const shiftRegId = `reg_s5_${runId}`;
  const shiftRegCode = `REG-S5-${runId.slice(0, 4)}`;
  step("Open dedicated Suite 5 cash register with ₹500 opening balance");
  const openReg = await apiReq(baseUrl, "POST", "/api/registers", {
    token: tokCashier,
    body: {
      id: shiftRegId,
      registerId: shiftRegCode,
      businessUnit: "RESTAURANT",
      status: "OPEN",
      openingBalance: 500,
      cashIn: 0,
      cashOut: 0,
      expectedClosing: 500
    }
  });
  assert.equal(openReg.status, 201);

  // 2. Settle a new session onto shiftRegId, and retry the same settle idempotencyKey -> prove single SALE entry
  const table11 = tables[10]; // T-11
  step(`Open ${table11.code}, place order, and test duplicate SALE prevention on retry`);
  const s11 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table11.id, guestCount: 2 } });
  const sess11Id = s11.data.session.id;
  await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sess11Id,
      idempotencyKey: `s5_ord11_${runId}`,
      items: [{ itemCode: "FOOD-PANEER", quantity: 1 }, { itemCode: "BAR-MALT", variantId: "v30", quantity: 1 }]
    }
  });
  const bill11 = await apiReq(baseUrl, "GET", `/api/sessions/${sess11Id}/bill?serviceCharge=true`, { token: tokCashier });
  const pay11 = Number(bill11.data.taxResult.grandTotalPayable);

  const settle11Key = `s5_set11_${runId}`;
  const set11a = await apiReq(baseUrl, "POST", `/api/sessions/${sess11Id}/settle`, {
    token: tokCashier,
    body: { idempotencyKey: settle11Key, closeSession: true, registerId: shiftRegId, entries: [{ paymentMethod: "CASH", amount: pay11 }] }
  });
  const set11b = await apiReq(baseUrl, "POST", `/api/sessions/${sess11Id}/settle`, {
    token: tokCashier,
    body: { idempotencyKey: settle11Key, closeSession: true, registerId: shiftRegId, entries: [{ paymentMethod: "CASH", amount: pay11 }] }
  });
  assert.equal(set11a.status, 201);
  assert.equal(set11b.status, 200);
  assert.equal(set11b.data.replayed, true);

  const regTxns11 = await db.query(
    "SELECT id, amount, transaction_type FROM anchor_local_register_transactions WHERE tenant_id = $1 AND (register_id = $2 OR register_id = $3)",
    [tenantId, shiftRegId, shiftRegCode]
  );
  assert.equal(regTxns11.rowCount, 1, `Expected exactly 1 SALE entry for ${shiftRegCode}, got ${regTxns11.rowCount}`);
  assert.equal(toPaise(regTxns11.rows[0].amount), toPaise(pay11));

  // 3. Compare /api/reports/cashier against independent SQL queries across ALL settled records in the tenant
  step("Independently reconcile /api/reports/cashier against raw PostgreSQL tables");
  const reportRes = await apiReq(baseUrl, "GET", "/api/reports/cashier", { token: tokManager });
  assert.equal(reportRes.status, 200);
  const rpt = reportRes.data;

  const sqlPay = (await db.query(
    "SELECT payment_method, SUM(amount)::numeric(12,2) AS total, COUNT(*)::int AS count FROM anchor_local_payments WHERE tenant_id = $1 AND status = 'SETTLED' GROUP BY payment_method",
    [tenantId]
  )).rows;
  const sqlInv = (await db.query(
    "SELECT bill_class, SUM(grand_total)::numeric(12,2) AS total, COUNT(*)::int AS count FROM anchor_local_invoices i WHERE tenant_id = $1 AND status = 'ISSUED' AND NOT EXISTS (SELECT 1 FROM anchor_local_settlements s WHERE s.tenant_id = i.tenant_id AND s.session_id = i.session_id AND s.status = 'REVERSED') GROUP BY bill_class",
    [tenantId]
  )).rows;
  const sqlRound = (await db.query(
    "SELECT COALESCE(SUM(bill_total_before_rounding),0)::numeric(12,2) AS total_before_rounding, COALESCE(SUM(round_off_amount),0)::numeric(12,2) AS total_round_off, COALESCE(SUM(grand_total_payable),0)::numeric(12,2) AS total_payable, COUNT(*)::int AS settlement_count FROM anchor_local_settlements WHERE tenant_id = $1 AND status = 'SETTLED'",
    [tenantId]
  )).rows[0];

  const rptPayTotalPaise = rpt.paymentsByMethod.reduce((s, r) => s + toPaise(r.total), 0);
  const sqlPayTotalPaise = sqlPay.reduce((s, r) => s + toPaise(r.total), 0);
  assert.equal(rptPayTotalPaise, sqlPayTotalPaise, "Cashier report payment total disagrees with SQL payments!");
  assert.equal(toPaise(rpt.roundingSummary.total_payable), toPaise(sqlRound.total_payable));
  assert.equal(toPaise(rpt.roundingSummary.total_round_off), toPaise(sqlRound.total_round_off));
  assert.equal(Number(rpt.roundingSummary.settlement_count), Number(sqlRound.settlement_count));

  const rptInvTotalPaise = rpt.invoicesByClass.reduce((s, r) => s + toPaise(r.total), 0);
  const sqlInvTotalPaise = sqlInv.reduce((s, r) => s + toPaise(r.total), 0);
  assert.equal(rptInvTotalPaise, sqlInvTotalPaise, "Cashier report invoice total disagrees with SQL invoices!");
  assert.equal(rptInvTotalPaise + toPaise(rpt.roundingSummary.total_round_off), toPaise(rpt.roundingSummary.total_payable));

  // 4. Close the Suite 5 register cleanly and verify closed state persists
  step("Close Suite 5 cash register and verify CLOSED status & closing balance");
  const expectedClose = 500 + pay11;
  const closeReg = await apiReq(baseUrl, "PATCH", `/api/registers/${shiftRegId}`, {
    token: tokCashier,
    body: { status: "CLOSED", physicalClosing: expectedClose, closedAt: new Date().toISOString() }
  });
  assert.equal(closeReg.status, 200);
  const closedDb = (await db.query("SELECT status, expected_closing, physical_closing FROM anchor_local_cash_registers WHERE tenant_id = $1 AND id = $2", [tenantId, shiftRegId])).rows[0];
  assert.equal(closedDb.status, "CLOSED");
  assert.equal(toPaise(closedDb.expected_closing), toPaise(expectedClose));
  assert.equal(toPaise(closedDb.physical_closing), toPaise(expectedClose));

  return {
    name: "suite5-cash-register",
    status: "PASSED",
    sequence,
    metrics: {
      shiftPayable: pay11,
      reportTotalPayable: Number(rpt.roundingSummary.total_payable),
      reportTotalRoundOff: Number(rpt.roundingSummary.total_round_off),
      settledCount: Number(rpt.roundingSummary.settlement_count)
    }
  };
}
