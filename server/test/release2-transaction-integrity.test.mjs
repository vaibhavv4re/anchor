import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getIstBusinessDate, getIstFinancialYear } from "../src/utils/istDate.mjs";
import { allocatePaymentsToInvoices, calculateCeilingRoundOff, getCurrentFinancialYear, settleSessionAndIssueInvoices, reverseSettlement } from "../src/services/billingService.mjs";
import { formatReceiptEscPos } from "../src/services/printService.mjs";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";

test("IST business date and financial year use Asia/Kolkata around April 1 midnight IST", () => {
  // 2026-03-31 18:29:59 UTC == 2026-03-31 23:59:59 IST
  const beforeMidnightIst = new Date("2026-03-31T18:29:59Z");
  assert.equal(getIstBusinessDate(beforeMidnightIst), "2026-03-31");
  assert.equal(getIstFinancialYear(beforeMidnightIst), "25-26");
  assert.equal(getCurrentFinancialYear(beforeMidnightIst), "25-26");

  // 2026-03-31 18:30:01 UTC == 2026-04-01 00:00:01 IST (still March 31 in UTC!)
  const afterMidnightIst = new Date("2026-03-31T18:30:01Z");
  assert.equal(getIstBusinessDate(afterMidnightIst), "2026-04-01");
  assert.equal(getIstFinancialYear(afterMidnightIst), "26-27");
  assert.equal(getCurrentFinancialYear(afterMidnightIst), "26-27");
});

test("allocatePaymentsToInvoices reconciles split Food/Bar invoices and multi-tender payments", () => {
  const invoices = [
    { id: "inv-food", billClass: "FOOD", grandTotal: 3000 },
    { id: "inv-bar", billClass: "BAR", grandTotal: 2000 }
  ];
  const payments = [
    { id: "pay-upi", paymentMethod: "UPI", amount: 3500 },
    { id: "pay-cash", paymentMethod: "CASH", amount: 1500 }
  ];

  const allocs = allocatePaymentsToInvoices(payments, invoices);
  const sumByInvoice = (id) => allocs.filter((a) => a.invoiceId === id).reduce((s, a) => s + a.allocatedAmount, 0);
  const sumByPayment = (id) => allocs.filter((a) => a.paymentId === id).reduce((s, a) => s + a.allocatedAmount, 0);

  assert.equal(sumByInvoice("inv-food"), 3000);
  assert.equal(sumByInvoice("inv-bar"), 2000);
  assert.equal(sumByPayment("pay-upi"), 3500);
  assert.equal(sumByPayment("pay-cash"), 1500);
  assert.equal(allocs.length, 3); // UPI->FOOD(3000), UPI->BAR(500), CASH->BAR(1500)

  // Food-only
  const foodOnly = allocatePaymentsToInvoices([{ id: "p1", amount: 450 }], [{ id: "i1", billClass: "FOOD", grandTotal: 450 }]);
  assert.equal(foodOnly.length, 1);
  assert.equal(foodOnly[0].billClass, "FOOD");
  assert.equal(foodOnly[0].allocatedAmount, 450);

  // Bar-only
  const barOnly = allocatePaymentsToInvoices([{ id: "p1", amount: 750 }], [{ id: "i1", billClass: "BAR", grandTotal: 750 }]);
  assert.equal(barOnly.length, 1);
  assert.equal(barOnly[0].billClass, "BAR");
  assert.equal(barOnly[0].allocatedAmount, 750);

  // Combined bill, single tender
  const combSingle = allocatePaymentsToInvoices(
    [{ id: "p1", amount: 1200 }],
    [{ id: "f1", billClass: "FOOD", grandTotal: 700 }, { id: "b1", billClass: "BAR", grandTotal: 500 }]
  );
  assert.equal(combSingle.filter(a => a.invoiceId === "f1").reduce((s, a) => s + a.allocatedAmount, 0), 700);
  assert.equal(combSingle.filter(a => a.invoiceId === "b1").reduce((s, a) => s + a.allocatedAmount, 0), 500);

  // Uneven paise amounts (no rounding drift)
  const uneven = allocatePaymentsToInvoices(
    [{ id: "p1", amount: 100.01 }, { id: "p2", amount: 200.02 }],
    [{ id: "f1", billClass: "FOOD", grandTotal: 150.01 }, { id: "b1", billClass: "BAR", grandTotal: 150.02 }]
  );
  const sumUnevenFood = Math.round(uneven.filter(a => a.invoiceId === "f1").reduce((s, a) => s + a.allocatedAmount, 0) * 100) / 100;
  const sumUnevenBar = Math.round(uneven.filter(a => a.invoiceId === "b1").reduce((s, a) => s + a.allocatedAmount, 0) * 100) / 100;
  assert.equal(sumUnevenFood, 150.01);
  assert.equal(sumUnevenBar, 150.02);

  // Ceiling round-off acceptance matrix
  assert.deepEqual(calculateCeilingRoundOff(851.25), { billTotalBeforeRounding: 851.25, roundOffAmount: 0.75, grandTotalPayable: 852 });
  assert.deepEqual(calculateCeilingRoundOff(851.01), { billTotalBeforeRounding: 851.01, roundOffAmount: 0.99, grandTotalPayable: 852 });
  assert.deepEqual(calculateCeilingRoundOff(851.99), { billTotalBeforeRounding: 851.99, roundOffAmount: 0.01, grandTotalPayable: 852 });
  assert.deepEqual(calculateCeilingRoundOff(852.00), { billTotalBeforeRounding: 852.00, roundOffAmount: 0, grandTotalPayable: 852 });
  assert.deepEqual(calculateCeilingRoundOff(852.25), { billTotalBeforeRounding: 852.25, roundOffAmount: 0.75, grandTotalPayable: 853 });

  // Split invoices + round-off: invoices keep exact balances, round-off allocated separately
  const withRoundOff = allocatePaymentsToInvoices(
    [{ id: "p1", amount: 852 }],
    [{ id: "f1", billClass: "FOOD", grandTotal: 500.25 }, { id: "b1", billClass: "BAR", grandTotal: 351.00 }],
    0.75
  );
  assert.equal(withRoundOff.find(a => a.invoiceId === "f1")?.allocatedAmount, 500.25);
  assert.equal(withRoundOff.find(a => a.invoiceId === "b1")?.allocatedAmount, 351.00);
  const roAlloc = withRoundOff.find(a => a.allocationType === "ROUND_OFF");
  assert.ok(roAlloc);
  assert.equal(roAlloc.invoiceId, null);
  assert.equal(roAlloc.allocatedAmount, 0.75);

  // Printed receipt includes Round Off (+) and TOTAL PAYABLE
  const receiptB64 = formatReceiptEscPos({
    billNumber: "BILL-1",
    invoiceNumber: "INV/26-27/00001",
    tableCode: "T-1",
    items: [{ name: "Paneer Tikka", quantity: 1, lineTotal: 851.25 }],
    billTotalBeforeRounding: 851.25,
    roundOffAmount: 0.75,
    grandTotalPayable: 852.00,
    payments: [{ paymentMethod: "CASH", amount: 852.00 }]
  });
  const receiptText = Buffer.from(receiptB64, "base64").toString("ascii");
  assert.match(receiptText, /Bill Total\s+:\s+Rs\.851\.25/);
  assert.match(receiptText, /Round Off \(\+\)\s+:\s+Rs\.0\.75/);
  assert.match(receiptText, /TOTAL PAYABLE\s+:\s+Rs\.852\.00/);
});

test("real PostgreSQL: combined Food+Bar settlement idempotent replay, cash register, closure, and concurrency", async (t) => {
  const dbUrl = process.env.DATABASE_URL || "postgres://anchor:anchor@127.0.0.1:5432/anchor_lan";
  const db = createDatabase(dbUrl);
  let pgAvailable = false;
  try {
    pgAvailable = await db.ping();
  } catch {
    pgAvailable = false;
  }
  if (!pgAvailable) {
    await db.close();
    t.skip("Local PostgreSQL not reachable on 127.0.0.1:5432");
    return;
  }

  await db.migrate();
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `tenant_rel2_${suffix}`;
  const staffId = `staff_rel2_${suffix}`;
  const areaId = `area_rel2_${suffix}`;
  const tableId = `tbl_rel2_${suffix}`;
  const table2Id = `tbl2_rel2_${suffix}`;
  const regId = `reg_rel2_${suffix}`;
  const sess1Id = `sess_rel2_1_${suffix}`;
  const sess2Id = `sess_rel2_2_${suffix}`;
  const issued = issueToken();

  t.after(async () => {
    try {
      await db.query("DELETE FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_register_transactions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_cash_registers WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_payment_allocations WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_payments WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_invoices WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_settlements WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_bill_revisions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_orders WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_table_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tables WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_dining_areas WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_menu_items WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_invoice_sequences WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_staff WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tenants WHERE id=$1", [tenantId]);
    } finally {
      await db.close();
    }
  });

  // Seed isolated test tenant, staff, menu, cash register, and two sessions
  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Rel2 Test', 'Rel2 Test LLP')", [tenantId]);
  await db.query(
    "INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status) VALUES ($1, $2, 'Cashier Rel2', 'role-cashier', 'cashier', 'scrypt$00$00', 'ACTIVE')",
    [staffId, tenantId]
  );
  await db.query(
    "INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours')",
    [randomUUID(), tenantId, staffId, issued.hash]
  );
  await db.query(
    "INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'MAIN', 'Main Hall', 'DINING')",
    [areaId, tenantId]
  );
  await db.query(
    "INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-99', 99), ($4, $2, $3, 'T-98', 98)",
    [tableId, tenantId, areaId, table2Id]
  );
  await db.query(
    `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, tax_profile, routing)
     VALUES ($1, $2, 'FOOD-1', 'Paneer Tikka', 'STARTERS', 200, 'GST_5', 'KITCHEN_LINE'),
            ($3, $2, 'BAR-1', 'Single Malt 30ml', 'SINGLE MALT', 500, 'LIQUOR_VAT', 'BAR')`,
    [`m1_${suffix}`, tenantId, `m2_${suffix}`]
  );
  await db.query(
    `INSERT INTO anchor_local_cash_registers (id, tenant_id, register_id, business_unit, status, operator_name, opening_balance, cash_in, expected_closing)
     VALUES ($1, $2, 'REG-REL2', 'RESTAURANT', 'OPEN', 'Cashier Rel2', 1000, 0, 1000)`,
    [regId, tenantId]
  );

  for (const [idx, sid] of [sess1Id, sess2Id].entries()) {
    const tbl = idx === 0 ? tableId : table2Id;
    const tCode = idx === 0 ? "T-99" : "T-98";
    const tNum = idx === 0 ? 99 : 98;
    await db.query(
      "INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, $4, $5, 'OCCUPIED', 'UNBILLED', $6)",
      [sid, tenantId, tbl, tCode, tNum, staffId]
    );
    await db.query(
      `INSERT INTO anchor_local_orders (id, tenant_id, session_id, idempotency_key, order_number, order_status, subtotal, payload)
       VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', 700, $6::jsonb)`,
      [
        `ord_${sid}`,
        tenantId,
        sid,
        `idem_ord_${sid}`,
        `ORD-${sid}`,
        JSON.stringify({
          items: [
            { itemCode: "FOOD-1", itemName: "Paneer Tikka", quantity: 1, unitPrice: 200, category: "STARTERS" },
            { itemCode: "BAR-1", itemName: "Single Malt 30ml", quantity: 1, unitPrice: 500, category: "SINGLE MALT" }
          ]
        })
      ]
    );
  }

  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${issued.token}`, "Content-Type": "application/json" };

  // Compute preview total from server
  const prevRes = await fetch(`${baseUrl}/api/sessions/${sess1Id}/bill?serviceCharge=true`, {
    headers: { Authorization: `Bearer ${issued.token}` }
  });
  assert.equal(prevRes.status, 200);
  const { taxResult } = await prevRes.json();
  const billBeforeRound = Number(taxResult.billTotalBeforeRounding ?? taxResult.grandTotal);
  const roundOffAmt = Number(taxResult.roundOffAmount ?? 0);
  const grandTotal = Number(taxResult.grandTotalPayable ?? taxResult.grandTotal);
  const cashPart = Math.round((grandTotal / 2) * 100) / 100;
  const upiPart = Math.round((grandTotal - cashPart) * 100) / 100;

  // Reject unrounded payment if roundOffAmt > 0
  if (roundOffAmt > 0) {
    const unroundedRes = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        idempotencyKey: `unrounded-${suffix}`,
        entries: [{ paymentMethod: "CASH", amount: billBeforeRound }]
      })
    });
    assert.equal(unroundedRes.status, 400);
  }

  // A. Settle combined Food+Bar bill with closeSession=true, then replay 3 times (simulating dropped HTTP responses)
  const idemKey = `rel2-accept-${suffix}`;
  const payload = {
    idempotencyKey: idemKey,
    closeSession: true,
    includeServiceCharge: true,
    entries: [
      { paymentMethod: "CASH", amount: cashPart },
      { paymentMethod: "UPI", amount: upiPart, referenceNo: "UPI-123" }
    ]
  };

  const firstRes = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  });
  assert.equal(firstRes.status, 201);
  const firstBody = await firstRes.json();
  assert.equal(firstBody.replayed, false);
  assert.equal(firstBody.invoices.length, 2);
  assert.equal(firstBody.session.status, "CLOSED");
  assert.equal(firstBody.session.bill_status, "PAID");

  for (let i = 0; i < 3; i++) {
    const retryRes = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json();
    assert.equal(retryBody.replayed, true);
    assert.equal(retryBody.settlementId, firstBody.settlementId);
    assert.equal(retryBody.invoices.length, 2);
  }

  // Gate 1: Same idempotencyKey with different payload must return 409 IDEMPOTENCY_KEY_REUSED
  const mismatchRetry = await fetch(`${baseUrl}/api/sessions/${sess1Id}/settle`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...payload,
      entries: [{ paymentMethod: "CASH", amount: grandTotal }]
    })
  });
  assert.equal(mismatchRetry.status, 409);
  const mismatchBody = await mismatchRetry.json();
  assert.equal(mismatchBody.error, "IDEMPOTENCY_KEY_REUSED");

  // Verify exact PostgreSQL counts after 1 settlement + 3 retries
  const [settleCnt, invCnt, payCnt, allocRows, regRow, rtxnCnt, sessRow] = await Promise.all([
    db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE tenant_id=$1 AND session_id=$2", [tenantId, sess1Id]),
    db.query("SELECT id, bill_class, grand_total FROM anchor_local_invoices WHERE tenant_id=$1 AND session_id=$2 ORDER BY bill_class", [tenantId, sess1Id]),
    db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_payments WHERE tenant_id=$1 AND session_id=$2", [tenantId, sess1Id]),
    db.query("SELECT bill_class, allocated_amount FROM anchor_local_payment_allocations WHERE tenant_id=$1 AND settlement_id=$2", [tenantId, firstBody.settlementId]),
    db.query("SELECT cash_in, expected_closing FROM anchor_local_cash_registers WHERE id=$1", [regId]),
    db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_register_transactions WHERE tenant_id=$1 AND reference_id=$2", [tenantId, firstBody.settlementId]),
    db.query("SELECT status, bill_status, closed_at FROM anchor_local_table_sessions WHERE id=$1", [sess1Id])
  ]);

  assert.equal(settleCnt.rows[0].cnt, 1);
  assert.equal(invCnt.rows.length, 2);
  assert.equal(payCnt.rows[0].cnt, 2);
  assert.equal(rtxnCnt.rows[0].cnt, 2);
  assert.equal(Number(regRow.rows[0].cash_in), cashPart);
  assert.equal(Number(regRow.rows[0].expected_closing), Math.round((1000 + cashPart) * 100) / 100);
  assert.equal(sessRow.rows[0].status, "CLOSED");
  assert.equal(sessRow.rows[0].bill_status, "PAID");
  assert.ok(sessRow.rows[0].closed_at);

  const allocTotal = Math.round(allocRows.rows.reduce((s, r) => s + Number(r.allocated_amount), 0) * 100) / 100;
  assert.equal(allocTotal, grandTotal);

  // Cashier report includes roundingSummary and separates INVOICE vs ROUND_OFF allocations
  const reportRes = await fetch(`${baseUrl}/api/reports/cashier`, {
    headers: { Authorization: `Bearer ${issued.token}` }
  });
  assert.equal(reportRes.status, 200);
  const reportBody = await reportRes.json();
  assert.ok(reportBody.roundingSummary);
  assert.equal(Number(reportBody.roundingSummary.total_payable), grandTotal);
  assert.equal(Number(reportBody.roundingSummary.total_round_off), roundOffAmt);
  const invoiceAllocsSum = reportBody.allocationsByClass
    .filter(r => r.allocation_type === "INVOICE")
    .reduce((s, r) => s + Number(r.total), 0);
  const roundOffAllocsSum = reportBody.allocationsByClass
    .filter(r => r.allocation_type === "ROUND_OFF")
    .reduce((s, r) => s + Number(r.total), 0);
  assert.equal(Math.round((invoiceAllocsSum + roundOffAllocsSum) * 100) / 100, grandTotal);

  // Multi-tender (CASH + UPI) reversal compensates both register txns and blocks duplicate reversal
  const revMulti = await db.transaction((client) => reverseSettlement(client, {
    tenantId, actorId: staffId, settlementId: firstBody.settlementId, reason: "MULTI_TENDER_REVERSAL"
  }));
  assert.equal(revMulti.status, "REVERSED");
  assert.equal(revMulti.roundOffAmount, roundOffAmt);
  const refundTxns = await db.query(
    "SELECT payment_method, amount FROM anchor_local_register_transactions WHERE tenant_id=$1 AND reference_id=$2 AND transaction_type='REFUND'",
    [tenantId, firstBody.settlementId]
  );
  assert.equal(refundTxns.rowCount, 2);
  await assert.rejects(
    () => db.transaction((client) => reverseSettlement(client, {
      tenantId, actorId: staffId, settlementId: firstBody.settlementId, reason: "DUPLICATE_REVERSAL"
    })),
    /SETTLEMENT_ALREADY_REVERSED/
  );
  const refundTxnsAfter = await db.query(
    "SELECT COUNT(*)::int AS cnt FROM anchor_local_register_transactions WHERE tenant_id=$1 AND reference_id=$2 AND transaction_type='REFUND'",
    [tenantId, firstBody.settlementId]
  );
  assert.equal(refundTxnsAfter.rows[0].cnt, 2);

  // B. Concurrent settlement race with two DIFFERENT idempotencyKeys on sess2Id
  const [race1, race2] = await Promise.all([
    fetch(`${baseUrl}/api/sessions/${sess2Id}/settle`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...payload, idempotencyKey: `race-a-${suffix}` })
    }),
    fetch(`${baseUrl}/api/sessions/${sess2Id}/settle`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...payload, idempotencyKey: `race-b-${suffix}` })
    })
  ]);
  const statuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409]);

  const raceSettleCnt = await db.query(
    "SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE tenant_id=$1 AND session_id=$2",
    [tenantId, sess2Id]
  );
  assert.equal(raceSettleCnt.rows[0].cnt, 1);

  // C. Mid-transaction rollback check (forced error inside transaction rolls back everything)
  const sess3Id = `sess_rel2_3_${suffix}`;
  const table3Id = `tbl3_rel2_${suffix}`;
  await db.query(
    "INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-97', 97)",
    [table3Id, tenantId, areaId]
  );
  await db.query(
    "INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, 'T-97', 97, 'OCCUPIED', 'UNBILLED', $4)",
    [sess3Id, tenantId, table3Id, staffId]
  );
  await assert.rejects(
    () => db.transaction(async (client) => {
      await client.query("INSERT INTO anchor_local_settlements (id, tenant_id, session_id, correlation_id, grand_total, tendered_total, status) VALUES ($1,$2,$3,$4,100,100,'SETTLED')", [`SET-RB-${suffix}`, tenantId, sess3Id, `rb-${suffix}`]);
      throw new Error("FORCED_ROLLBACK");
    }),
    /FORCED_ROLLBACK/
  );
  const rbCheck = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE id=$1", [`SET-RB-${suffix}`]);
  assert.equal(rbCheck.rows[0].cnt, 0);

  // D. Gate 2: Ambiguous open registers reject unless registerId is explicitly specified
  const reg2Id = `reg2_rel2_${suffix}`;
  await db.query(
    `INSERT INTO anchor_local_cash_registers (id, tenant_id, register_id, business_unit, status, operator_name, opening_balance, cash_in, expected_closing)
     VALUES ($1, $2, 'REG-REL2-B', 'RESTAURANT', 'OPEN', 'Cashier 2', 500, 0, 500)`,
    [reg2Id, tenantId]
  );
  await db.query(
    `INSERT INTO anchor_local_orders (id, tenant_id, session_id, idempotency_key, order_number, order_status, subtotal, payload)
     VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', 200, $6::jsonb)`,
    [`ord_${sess3Id}`, tenantId, sess3Id, `idem_ord_${sess3Id}`, `ORD-${sess3Id}`, JSON.stringify({ items: [{ itemCode: "FOOD-1", itemName: "Paneer Tikka", quantity: 1, unitPrice: 200, category: "STARTERS" }] })]
  );
  const prev3Res = await fetch(`${baseUrl}/api/sessions/${sess3Id}/bill?serviceCharge=true`, {
    headers: { Authorization: `Bearer ${issued.token}` }
  });
  const prev3Total = Number((await prev3Res.json()).taxResult.grandTotal);

  const ambigRes = await fetch(`${baseUrl}/api/sessions/${sess3Id}/settle`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      idempotencyKey: `ambig-${suffix}`,
      entries: [{ paymentMethod: "CASH", amount: prev3Total }]
    })
  });
  assert.equal(ambigRes.status, 409);
  assert.equal((await ambigRes.json()).error, "AMBIGUOUS_CASH_REGISTER");

  // Specifying explicit registerId succeeds and posts only to that register
  const explicitRes = await fetch(`${baseUrl}/api/sessions/${sess3Id}/settle`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      idempotencyKey: `explicit-${suffix}`,
      registerId: "REG-REL2-B",
      entries: [{ paymentMethod: "CASH", amount: prev3Total }]
    })
  });
  assert.equal(explicitRes.status, 201);
  const explicitBody = await explicitRes.json();
  assert.equal(explicitBody.postedRegisterId, "REG-REL2-B");

  // E. Gate 3: Reversal preserves original allocations and records SETTLEMENT_REVERSED
  await db.transaction((client) => reverseSettlement(client, {
    tenantId, actorId: staffId, settlementId: explicitBody.settlementId, reason: "TEST_REVERSAL"
  }));
  const [revSettle, revAllocs] = await Promise.all([
    db.query("SELECT status FROM anchor_local_settlements WHERE id=$1", [explicitBody.settlementId]),
    db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_payment_allocations WHERE settlement_id=$1", [explicitBody.settlementId])
  ]);
  assert.equal(revSettle.rows[0].status, "REVERSED");
  assert.equal(revAllocs.rows[0].cnt, 1);

  // F. Gate 4: Atomic rollback at every stage (settlement, invoice, payment, allocation, register_txn, register_update, session_update)
  const sess4Id = `sess_rel2_4_${suffix}`;
  const table4Id = `tbl4_rel2_${suffix}`;
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-96', 96)", [table4Id, tenantId, areaId]);
  await db.query("INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, 'T-96', 96, 'OCCUPIED', 'UNBILLED', $4)", [sess4Id, tenantId, table4Id, staffId]);
  await db.query(
    `INSERT INTO anchor_local_orders (id, tenant_id, session_id, idempotency_key, order_number, order_status, subtotal, payload)
     VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', 200, $6::jsonb)`,
    [`ord_${sess4Id}`, tenantId, sess4Id, `idem_ord_${sess4Id}`, `ORD-${sess4Id}`, JSON.stringify({ items: [{ itemCode: "FOOD-1", itemName: "Paneer Tikka", quantity: 1, unitPrice: 200, category: "STARTERS" }] })]
  );

  const stages = [
    "INSERT INTO anchor_local_settlements",
    "INSERT INTO anchor_local_invoices",
    "INSERT INTO anchor_local_payments",
    "INSERT INTO anchor_local_payment_allocations",
    "INSERT INTO anchor_local_register_transactions",
    "UPDATE anchor_local_cash_registers",
    "UPDATE anchor_local_table_sessions"
  ];
  for (const stageSql of stages) {
    await assert.rejects(
      () => db.transaction(async (client) => {
        const wrappedClient = {
          query: async (sql, params) => {
            if (String(sql).includes(stageSql)) throw new Error(`FAIL_AT_${stageSql}`);
            return client.query(sql, params);
          }
        };
        return settleSessionAndIssueInvoices(wrappedClient, {
          tenantId, actorId: staffId, sessionId: sess4Id, registerId: "REG-REL2-B",
          entries: [{ paymentMethod: "CASH", amount: prev3Total }], correlationId: `rb-${stageSql.slice(0, 12)}-${suffix}`, closeSession: true
        });
      }),
      /FAIL_AT_/
    );
    const s4 = await db.query("SELECT status, bill_status FROM anchor_local_table_sessions WHERE id=$1", [sess4Id]);
    assert.equal(s4.rows[0].status, "OCCUPIED");
    assert.equal(s4.rows[0].bill_status, "UNBILLED");
  }
});
