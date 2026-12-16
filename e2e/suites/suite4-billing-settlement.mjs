import assert from "node:assert/strict";
import { reverseSettlement } from "../../server/src/services/billingService.mjs";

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

export async function runSuite4BillingSettlement({ env, seeded }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tables, tenantId, registerId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokCashier = await loginApi(baseUrl, staff.cashier.pin);

  // 1. Combined Food + Bar session on T-09 (AC Lounge)
  const table9 = tables[8]; // T-09 (AC)
  step(`Open ${table9.code} and place combined Food + Bar order for split-invoice & round-off audit`);
  const s9 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table9.id, guestCount: 2 } });
  assert.equal(s9.status, 201);
  const sess9Id = s9.data.session.id;

  const ord9 = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sess9Id,
      idempotencyKey: `s4_ord9_${runId}`,
      items: [
        { itemCode: "FOOD-PANEER", quantity: 1 },
        { itemCode: "BAR-MALT", variantId: "v60", quantity: 1 }
      ]
    }
  });
  assert.equal(ord9.status, 201);

  // 2. Preview bill with & without service charge and verify ceiling round-off math
  step("Preview bill with serviceCharge=true and serviceCharge=false and verify ceiling round-off");
  const prevWithSvc = await apiReq(baseUrl, "GET", `/api/sessions/${sess9Id}/bill?serviceCharge=true`, { token: tokCashier });
  const prevNoSvc = await apiReq(baseUrl, "GET", `/api/sessions/${sess9Id}/bill?serviceCharge=false`, { token: tokCashier });
  assert.equal(prevWithSvc.status, 200);
  assert.equal(prevNoSvc.status, 200);
  assert.ok(Number(prevWithSvc.data.taxResult.serviceChargeAmount) > 0);
  assert.equal(Number(prevNoSvc.data.taxResult.serviceChargeAmount), 0);

  const taxRes = prevWithSvc.data.taxResult;
  const taxNoSvc = prevNoSvc.data.taxResult;
  // Service charge must NOT have GST/VAT applied to it
  assert.equal(Number(taxRes.totalTax), Number(taxNoSvc.totalTax), "GST/VAT changed when service charge was toggled!");
  // Food CGST/SGST vs Bar VAT separation
  const foodSec = taxRes.fiscalSections.find((s) => s.section === "FOOD");
  const barSec = taxRes.fiscalSections.find((s) => s.section === "BAR");
  assert.ok(foodSec && barSec, "Expected both FOOD and BAR fiscalSections");
  assert.ok(Number(foodSec.cgstAmount) > 0 && Number(foodSec.sgstAmount) > 0);
  assert.equal(Number(foodSec.vatAmount), 0);
  assert.ok(Number(barSec.vatAmount) > 0);
  assert.equal(Number(barSec.cgstAmount), 0);
  assert.equal(Number(barSec.sgstAmount), 0);
  const beforePaise = toPaise(taxRes.billTotalBeforeRounding ?? taxRes.grandTotal);
  const expectedPayablePaise = Math.ceil(beforePaise / 100) * 100;
  const expectedRoundOffPaise = expectedPayablePaise - beforePaise;
  assert.equal(toPaise(taxRes.grandTotalPayable), expectedPayablePaise);
  assert.equal(toPaise(taxRes.roundOffAmount), expectedRoundOffPaise);

  // Generate bill revision with 10% discount and verify discount reduces total
  step("Generate bill revision with discount and verify revision persistence");
  const revRes = await apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/bill-revisions`, {
    token: tokCashier,
    body: {
      includeServiceCharge: true,
      discountRecords: [{ id: `disc_${runId}`, discountAmount: 83.03, reason: "VIP" }]
    }
  });
  assert.equal(revRes.status, 201);
  assert.ok(Number(revRes.data.billRevision.grandTotal) < Number(taxRes.grandTotal));

  // 3. Reject underpayment, overpayment, and invalid negative tender with ZERO partial financial records
  step("Verify underpayment, overpayment, and invalid tender reject cleanly without partial DB records");
  const countFin = async () => {
    const counts = {};
    for (const tbl of ["anchor_local_settlements", "anchor_local_invoices", "anchor_local_payments", "anchor_local_payment_allocations", "anchor_local_register_transactions"]) {
      counts[tbl] = (await db.query(`SELECT COUNT(*)::int AS cnt FROM "${tbl}" WHERE tenant_id = $1`, [tenantId])).rows[0].cnt;
    }
    return counts;
  };
  const finBefore = await countFin();

  const payable = Number(taxRes.grandTotalPayable);
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
      token: tokCashier,
      body: { idempotencyKey: `s4_under_${runId}`, registerId, entries: [{ paymentMethod: "CASH", amount: payable - 10 }] }
    })).status,
    400
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
      token: tokCashier,
      body: { idempotencyKey: `s4_over_${runId}`, registerId, entries: [{ paymentMethod: "CASH", amount: payable + 10 }] }
    })).status,
    400
  );
  assert.equal(
    (await apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
      token: tokCashier,
      body: { idempotencyKey: `s4_neg_${runId}`, registerId, entries: [{ paymentMethod: "CASH", amount: -50 }] }
    })).status,
    400
  );
  assert.deepEqual(await countFin(), finBefore, "Rejected settlement left partial financial records!");

  // 4. Split-tender settlement (CASH + UPI + CARD) + duplicate retry + fingerprint mismatch + concurrent 2nd settlement
  step("Settle T-09 with 3 split tenders (CASH + UPI + CARD), test retry idempotency & 409 conflict");
  const cashAmt = Math.floor(payable / 3);
  const upiAmt = Math.floor(payable / 3);
  const cardAmt = Number((payable - cashAmt - upiAmt).toFixed(2));
  const settleKey = `s4_settle_${runId}`;
  const entries = [
    { paymentMethod: "CASH", amount: cashAmt },
    { paymentMethod: "UPI", amount: upiAmt },
    { paymentMethod: "CARD", amount: cardAmt }
  ];

  const [st1, st2] = await Promise.all([
    apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
      token: tokCashier,
      body: { idempotencyKey: settleKey, closeSession: true, registerId, entries }
    }),
    apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
      token: tokCashier,
      body: { idempotencyKey: settleKey, closeSession: true, registerId, entries }
    })
  ]);
  assert.ok([200, 201].includes(st1.status) && [200, 201].includes(st2.status));
  assert.equal(st1.data.settlementId, st2.data.settlementId, "Concurrent duplicate settle created 2 settlements!");

  // Same key + different tender split -> 409 IDEMPOTENCY_KEY_REUSED
  const mismatch = await apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
    token: tokCashier,
    body: { idempotencyKey: settleKey, closeSession: true, registerId, entries: [{ paymentMethod: "CASH", amount: payable }] }
  });
  assert.equal(mismatch.status, 409);

  // Different key on already-settled session -> rejected
  const secondSettle = await apiReq(baseUrl, "POST", `/api/sessions/${sess9Id}/settle`, {
    token: tokCashier,
    body: { idempotencyKey: `s4_dup2_${runId}`, closeSession: true, registerId, entries: [{ paymentMethod: "CASH", amount: payable }] }
  });
  assert.ok([400, 409].includes(secondSettle.status), `Expected 400/409 on double settlement, got ${secondSettle.status}`);

  // 5. Independent SQL audit of invoices, payments, allocations, and register postings for T-09
  step("Independently reconcile T-09 split invoices, 3 payments, allocations, and register ledger in SQL");
  const stRow = (await db.query("SELECT * FROM anchor_local_settlements WHERE tenant_id = $1 AND session_id = $2", [tenantId, sess9Id])).rows[0];
  assert.ok(stRow);
  const invRows = (await db.query("SELECT * FROM anchor_local_invoices WHERE tenant_id = $1 AND session_id = $2", [tenantId, sess9Id])).rows;
  assert.equal(invRows.length, 2, "Expected exactly 2 split invoices (FOOD + BAR)");
  const payRows = (await db.query("SELECT * FROM anchor_local_payments WHERE tenant_id = $1 AND settlement_id = $2", [tenantId, stRow.id])).rows;
  assert.equal(payRows.length, 3, "Expected 3 split-tender payment rows");
  assert.equal(payRows.reduce((s, p) => s + toPaise(p.amount), 0), toPaise(payable));

  const allocRows = (await db.query("SELECT * FROM anchor_local_payment_allocations WHERE tenant_id = $1 AND settlement_id = $2", [tenantId, stRow.id])).rows;
  assert.equal(allocRows.reduce((s, a) => s + toPaise(a.allocated_amount), 0), toPaise(payable));
  const roundAllocPaise = allocRows.filter((a) => a.allocation_type === "ROUND_OFF").reduce((s, a) => s + toPaise(a.allocated_amount), 0);
  assert.equal(roundAllocPaise, toPaise(stRow.round_off_amount));

  // Food-only session settlement check (1 FOOD invoice only)
  const table10 = tables[9]; // T-10
  step(`Open ${table10.code} for Food-only single-invoice settlement check`);
  const s10 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table10.id, guestCount: 1 } });
  const sess10Id = s10.data.session.id;
  await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: { sessionId: sess10Id, idempotencyKey: `s4_f10_${runId}`, items: [{ itemCode: "FOOD-CHICKEN", quantity: 1 }] }
  });
  const p10 = await apiReq(baseUrl, "GET", `/api/sessions/${sess10Id}/bill?serviceCharge=false`, { token: tokCashier });
  const pay10 = Number(p10.data.taxResult.grandTotalPayable);
  const st10 = await apiReq(baseUrl, "POST", `/api/sessions/${sess10Id}/settle`, {
    token: tokCashier,
    body: { idempotencyKey: `s4_st10_${runId}`, closeSession: true, includeServiceCharge: false, registerId, entries: [{ paymentMethod: "CASH", amount: pay10 }] }
  });
  assert.equal(st10.status, 201);
  assert.equal(st10.data.invoices.length, 1);
  assert.equal(st10.data.invoices[0].billClass, "FOOD");

  // 6. Explicit-zero tax check (0% tax config must not fall back to default rates)
  step("Verify explicit zero tax configuration preserves 0 tax without fallback");
  const tokManager = await loginApi(baseUrl, staff.manager.pin);
  const { taxConfigurationModel } = await import("../../businessos/platform/accounting/taxConfigurationModel.js");
  const zeroTaxCfg = {
    tenantId,
    serviceCharge: { enabled: false, rate: 0 },
    taxCategories: [
      { code: "ZERO_FOOD", name: "Zero Food", active: true },
      { code: "ZERO_BAR", name: "Zero Bar", active: true }
    ],
    taxRules: [
      { code: "RULE_ZERO_FOOD", taxCategoryCode: "ZERO_FOOD", rate: 0, taxType: "GST", splitMode: "CGST_SGST", cgstRate: 0, sgstRate: 0, active: true },
      { code: "RULE_ZERO_BAR", taxCategoryCode: "ZERO_BAR", rate: 0, taxType: "VAT", vatRate: 0, active: true }
    ],
    itemTaxMappings: { __default: "ZERO_FOOD", categoryDefaults: { WHISKY: "ZERO_BAR" }, itemOverrides: {} }
  };
  const zeroBill = taxConfigurationModel.computeBillTax({
    items: [
      { itemCode: "FOOD-PANEER", name: "Paneer", category: "STARTERS", price: 200, quantity: 1 },
      { itemCode: "BAR-MALT", name: "Malt", category: "WHISKY", price: 300, quantity: 1 }
    ],
    config: zeroTaxCfg
  });
  assert.equal(zeroBill.totalTax, 0, `Expected 0 tax for explicit zero-rate config, got ${zeroBill.totalTax}`);
  assert.equal(zeroBill.grandTotal, 500);

  // 7. Commercial waiver persistence & Settlement Reversal reconciliation
  step("Persist commercial waiver and verify reverseSettlement compensates register & payments");
  const waiverId = `waiv_${runId}`;
  const waiverRes = await apiReq(baseUrl, "POST", "/api/collections/commercial_waivers", {
    token: tokManager,
    body: { id: waiverId, session_id: sess10Id, waived_amount: 25, reason: "GOODWILL_E2E", status: "APPROVED" }
  });
  assert.ok([200, 201].includes(waiverRes.status), `Commercial waiver failed: ${JSON.stringify(waiverRes)}`);
  const wDb = await db.query("SELECT id FROM anchor_local_commercial_waivers WHERE tenant_id = $1 AND id = $2", [tenantId, waiverId]);
  assert.equal(wDb.rowCount, 1);

  const regBeforeRev = (await db.query("SELECT cash_in, expected_closing FROM anchor_local_cash_registers WHERE tenant_id = $1 AND id = $2", [tenantId, registerId])).rows[0];
  await db.transaction((client) => reverseSettlement(client, {
    tenantId,
    settlementId: st10.data.settlementId,
    actorId: staff.manager.id,
    reason: "E2E_REVERSAL_AUDIT",
    correlationId: `rev_${runId}`
  }));
  const st10After = (await db.query("SELECT status FROM anchor_local_settlements WHERE tenant_id = $1 AND id = $2", [tenantId, st10.data.settlementId])).rows[0];
  assert.equal(st10After.status, "REVERSED");
  const regAfterRev = (await db.query("SELECT cash_in, expected_closing FROM anchor_local_cash_registers WHERE tenant_id = $1 AND id = $2", [tenantId, registerId])).rows[0];
  assert.equal(toPaise(regAfterRev.expected_closing), toPaise(regBeforeRev.expected_closing) - toPaise(pay10));

  return {
    name: "suite4-billing-settlement",
    status: "PASSED",
    sequence,
    metrics: {
      combinedPayable: payable,
      roundOffPaise: expectedRoundOffPaise,
      splitInvoices: invRows.length,
      splitPayments: payRows.length,
      foodOnlyPayable: pay10
    }
  };
}
