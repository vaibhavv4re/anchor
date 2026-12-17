import test from 'node:test';
import assert from 'node:assert/strict';
import { CashierWorkspaceView, isBillFinanciallySettled } from '../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js';

const classify = (revision, invoices) =>
  CashierWorkspaceView.prototype.getBillFiscalInvoiceStatus.call({}, revision, invoices);

const section = (name, itemName) => ({ section: name, items: [{ name: itemName }] });

test('food-only bill accepts exactly one consolidated Food invoice', () => {
  const invoice = { id: 'food-single', invoiceNumber: 'INV-FOOD' };
  const result = classify({ fiscalSections: [section('FOOD', 'Meal'), { section: 'BAR', items: [] }] }, [invoice]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.expectedClasses, ['FOOD']);
  assert.equal(result.foodInvoice, invoice);
  assert.equal(result.barInvoice, null);
});

test('bar-only bill maps its legacy single-document invoice to Bar, not Food', () => {
  const invoice = { id: 'bar-single', invoiceNumber: 'INV-BAR' };
  const result = classify({ fiscalSections: [{ section: 'FOOD', items: [] }, section('BAR', 'Whisky')] }, [invoice]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.expectedClasses, ['BAR']);
  assert.equal(result.foodInvoice, null);
  assert.equal(result.barInvoice, invoice);
});

test('combined bill requires and accepts the Food and Bar invoice pair', () => {
  const food = { id: 'food', billClass: 'FOOD', invoiceNumber: 'INV-FOOD' };
  const bar = { id: 'bar', billClass: 'BAR', invoiceNumber: 'INV-BAR' };
  const result = classify({ fiscalSections: [section('FOOD', 'Meal'), section('BAR', 'Whisky')] }, [food, bar]);
  assert.equal(result.complete, true);
  assert.equal(result.foodInvoice, food);
  assert.equal(result.barInvoice, bar);
  assert.match(result.label, /Complete/);
});

test('partially issued combined bill is not misclassified as Food-only', () => {
  const food = { id: 'food', billClass: 'FOOD', invoiceNumber: 'INV-FOOD' };
  const result = classify({ fiscalSections: [section('FOOD', 'Meal'), section('BAR', 'Whisky')] }, [food]);
  assert.equal(result.complete, false);
  assert.deepEqual(result.expectedClasses, ['FOOD', 'BAR']);
  assert.deepEqual(result.missingClasses, ['BAR']);
  assert.equal(result.foodInvoice, food);
  assert.equal(result.barInvoice, null);
  assert.match(result.label, /Missing Bar/);
});

test('combined bill with no invoice documents reports both expected classes missing', () => {
  const result = classify({ fiscalSections: [section('FOOD', 'Meal'), section('BAR', 'Whisky')] }, []);
  assert.equal(result.complete, false);
  assert.deepEqual(result.missingClasses, ['FOOD', 'BAR']);
});

test('missing fiscal source remains unverified rather than guessing from a single invoice', () => {
  const invoice = { id: 'unknown', invoiceNumber: 'INV-UNKNOWN' };
  const result = classify({}, [invoice]);
  assert.equal(result.known, false);
  assert.equal(result.complete, false);
  assert.equal(result.foodInvoice, null);
  assert.equal(result.barInvoice, null);
  assert.match(result.label, /Unverified/);
});

test('duplicate fiscal documents are reported as a mismatch', () => {
  const first = { id: 'food-1', billClass: 'FOOD' };
  const second = { id: 'food-2', billClass: 'FOOD' };
  const result = classify({ fiscalSections: [section('FOOD', 'Meal')] }, [first, second]);
  assert.equal(result.complete, false);
  assert.match(result.label, /Mismatch/);
});

test('cashier does not classify a partial payment as a settled bill', () => {
  const session = {
    status: 'BILL_GENERATED',
    billStatus: 'PARTIALLY_PAID',
    paymentStatus: 'PARTIALLY_PAID'
  };
  const revision = {
    status: 'PARTIALLY_PAID',
    paymentStatus: 'PARTIALLY_PAID',
    grandTotal: 1539,
    settledAmount: 1500,
    outstandingAmount: 39
  };
  assert.equal(isBillFinanciallySettled(session, revision), false);
});

test('latest partial revision overrides stale paid session flags', () => {
  const staleSession = {
    status: 'PAYMENT_RECEIVED',
    billStatus: 'PAID',
    paymentStatus: 'SETTLED'
  };
  const partialRevision = {
    status: 'PARTIALLY_PAID',
    paymentStatus: 'PARTIALLY_PAID',
    outstandingAmount: 39
  };
  assert.equal(isBillFinanciallySettled(staleSession, partialRevision), false);
});

test('explicit partial payment status wins over a stale PAID revision status', () => {
  assert.equal(isBillFinanciallySettled({}, {
    status: 'PAID',
    paymentStatus: 'PARTIALLY_PAID',
    outstandingAmount: 39
  }), false);
});

test('cashier recognises fully paid, waiver-settled and complimentary revisions', () => {
  const session = { status: 'BILL_GENERATED', billStatus: 'PARTIALLY_PAID' };
  assert.equal(isBillFinanciallySettled(session, { paymentStatus: 'PAID' }), true);
  assert.equal(isBillFinanciallySettled(session, { payment_status: 'SETTLED_WITH_WAIVER' }), true);
  assert.equal(isBillFinanciallySettled(session, { settlementType: 'COMPLIMENTARY' }), true);
});

test('legacy sessions without a bill revision retain settled-state compatibility', () => {
  assert.equal(isBillFinanciallySettled({ status: 'PAYMENT_RECEIVED' }), true);
  assert.equal(isBillFinanciallySettled({ bill_status: 'PAID' }), true);
  assert.equal(isBillFinanciallySettled({ status: 'BILL_GENERATED', billStatus: 'PARTIALLY_PAID' }), false);
});
