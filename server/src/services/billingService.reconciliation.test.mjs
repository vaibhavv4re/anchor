import test from "node:test";
import assert from "node:assert/strict";
import { assertBillRevisionReconciles, resolveBillRevisionSettlementTotals } from "./billingService.mjs";

const makeRevision = () => ({
  id: "rev-1",
  tenantId: "tenant-1",
  sessionId: "session-1",
  items: [
    { lineItemId: "food-1", itemCode: "FOOD-1", name: "Meal", quantity: 1, price: 100, lineTotal: 100 },
    { lineItemId: "bar-1", itemCode: "BAR-1", name: "Drink", quantity: 1, price: 50, lineTotal: 50 }
  ],
  fiscalSections: [
    { section: "FOOD", items: [{ lineItemId: "food-1", itemCode: "FOOD-1", name: "Meal", quantity: 1, price: 100, lineTotal: 100 }], subtotal: 100, discounts: 0, taxableAmount: 100, totalTax: 5 },
    { section: "BAR", items: [{ lineItemId: "bar-1", itemCode: "BAR-1", name: "Drink", quantity: 1, price: 50, lineTotal: 50 }], subtotal: 50, discounts: 0, taxableAmount: 50, totalTax: 2.5 }
  ],
  grossSales: 150,
  discountsTotal: 0,
  taxableAmount: 150,
  totalTax: 7.5,
  serviceChargeAmount: 7.5,
  grandTotal: 165,
  billTotalBeforeRounding: 165,
  roundOffAmount: 0,
  grandTotalPayable: 165
});

test("approved bill revision reconciles source lines, fiscal sections and payable", () => {
  assert.equal(assertBillRevisionReconciles(makeRevision()), true);
});

test("bill revision ignores stale settlement fields when fiscal totals reconcile", () => {
  const revision = makeRevision();
  revision.billTotalBeforeRounding = 164;
  revision.roundOffAmount = 0;
  revision.grandTotalPayable = 164;
  assert.equal(assertBillRevisionReconciles(revision), true);
  assert.deepEqual(resolveBillRevisionSettlementTotals(revision), {
    billTotalBeforeRounding: 165,
    roundOffAmount: 0,
    grandTotalPayable: 165
  });
});

test("bill revision fails closed when a fiscal line is missing", () => {
  const revision = makeRevision();
  revision.fiscalSections[1].items = [];
  assert.throws(() => assertBillRevisionReconciles(revision), { code: "BILL_REVISION_LINE_COUNT_MISMATCH" });
});

test("bill revision fails closed when a section subtotal differs from its lines", () => {
  const revision = makeRevision();
  revision.fiscalSections[0].subtotal = 99;
  assert.throws(() => assertBillRevisionReconciles(revision), { code: "BILL_FISCAL_SECTION_SUBTOTAL_MISMATCH" });
});

test("bill revision fails closed when the bill payable does not reconcile", () => {
  const revision = makeRevision();
  revision.grandTotal = 166;
  assert.throws(() => assertBillRevisionReconciles(revision), { code: "BILL_GRAND_TOTAL_MISMATCH" });
});

test("legacy revision without payable fields resolves payable from saved grand total", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 654.5
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 654.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 655
  });
});

test("zero placeholder fields do not override a valid saved grand total", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 4068,
    billTotalBeforeRounding: 0,
    roundOffAmount: 0,
    grandTotalPayable: 0
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 4068,
    roundOffAmount: 0,
    grandTotalPayable: 4068
  });
});

test("stale saved payable does not override cashier ceiling rounding", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 4067.25,
    billTotalBeforeRounding: 4067.25,
    roundOffAmount: 0,
    grandTotalPayable: 4067
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 4067.25,
    roundOffAmount: 0.75,
    grandTotalPayable: 4068
  });
});

test("4067.25 bill total rounds up to 4068 like cashier ceiling round-off", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 4067.25,
    billTotalBeforeRounding: 4067.25,
    roundOffAmount: 0,
    grandTotalPayable: 0
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 4067.25,
    roundOffAmount: 0.75,
    grandTotalPayable: 4068
  });
});

test("half-rupee bill total rounds up to the next whole rupee", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 3223.5,
    billTotalBeforeRounding: 3223.5
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 3223.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 3224
  });
});

test("legacy revision derives missing round-off from an explicit saved payable", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 654.5,
    billTotalBeforeRounding: 654.5,
    grandTotalPayable: 655
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 654.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 655
  });
});

test("settlement totals read snake-case persisted round-off columns", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grand_total: 3223.5,
    bill_total_before_rounding: 3223.5,
    round_off_amount: 0.5,
    grand_total_payable: 3224
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 3223.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 3224
  });
});

test("settlement totals derive round-off from persisted payable when amount column is absent", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grand_total: 3223.5,
    bill_total_before_rounding: 3223.5,
    grand_total_payable: 3224
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 3223.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 3224
  });
});

test("settlement totals preserve explicit saved round-off and payable", () => {
  const totals = resolveBillRevisionSettlementTotals({
    grandTotal: 654.5,
    billTotalBeforeRounding: 654.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 655
  });
  assert.deepEqual(totals, {
    billTotalBeforeRounding: 654.5,
    roundOffAmount: 0.5,
    grandTotalPayable: 655
  });
});

test("settlement totals reject an empty or incomplete revision instead of treating it as zero", () => {
  assert.throws(
    () => resolveBillRevisionSettlementTotals({}),
    { code: "BILL_REVISION_SETTLEMENT_TOTALS_INVALID", status: 409 }
  );
  assert.throws(
    () => resolveBillRevisionSettlementTotals({ grandTotalPayable: 4068 }),
    { code: "BILL_REVISION_SETTLEMENT_TOTALS_INVALID", status: 409 }
  );
});

test("settlement totals reject non-numeric persisted totals", () => {
  assert.throws(
    () => resolveBillRevisionSettlementTotals({ grandTotal: "not-a-number" }),
    { code: "BILL_REVISION_SETTLEMENT_TOTALS_INVALID", status: 409 }
  );
});

test("an explicitly persisted zero bill total remains a valid zero total", () => {
  assert.deepEqual(resolveBillRevisionSettlementTotals({
    grandTotal: 0,
    billTotalBeforeRounding: 0,
    roundOffAmount: 0,
    grandTotalPayable: 0
  }), {
    billTotalBeforeRounding: 0,
    roundOffAmount: 0,
    grandTotalPayable: 0
  });
});
