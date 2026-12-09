import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { commercialWaiverModel } from '../businessos/platform/billing/commercialWaiverModel.js';
import { billRevisionModel } from '../businessos/platform/billing/billRevisionModel.js';
import { hasInvoiceIssuedInPeriod } from '../businessos/platform/billing/billReportingUtils.js';

const tenantId = 'tenant-waiver-test';
const sessionId = 'session-waiver-test';

function seed({ collected = 1500, priorWaived = [] } = {}) {
  offlineStore.setCollection('payments', collected > 0 ? [{
    id: 'pay-waiver-test', tenantId, tenant_id: tenantId,
    sessionId, session_id: sessionId, amount: collected, status: 'SETTLED'
  }] : []);
  offlineStore.setCollection('commercial_waivers', priorWaived);
  offlineStore.setCollection('bill_revisions', [{
    id: 'revision-waiver-test', tenantId, tenant_id: tenantId,
    sessionId, session_id: sessionId, revisionNumber: 1,
    grandTotal: 1862.09, invoiceStatus: 'ISSUED',
    invoiceNumber: 'INV/26-27/TEST', status: 'ISSUED'
  }]);
  offlineStore.setCollection('table_sessions', [{
    id: sessionId, tenantId, tenant_id: tenantId, status: 'BILLING'
  }]);
}

const params = {
  sessionId, amount: 362.09, reason: 'Customer service recovery',
  invoiceNumbers: ['INV/26-27/TEST'], billNumber: 'BILL-TEST',
  cashierId: 'cashier-1', cashierName: 'Test Cashier',
  tenantId, operationId: 'waiver-operation-1'
};

test('records a partial-payment balance waiver without changing invoice value', () => {
  seed();
  const waiver = commercialWaiverModel.recordWaiver(params);
  assert.equal(waiver.amount, 362.09);
  assert.equal(waiver.reason, 'Customer service recovery');
  assert.equal(waiver.cashierName, 'Test Cashier');
  assert.equal(waiver.status, 'RECORDED');
  assert.equal(commercialWaiverModel.getTotalForSession(sessionId, tenantId), 362.09);

  const revision = billRevisionModel.markRevisionPaid(sessionId, tenantId);
  assert.equal(revision.paymentStatus, 'SETTLED_WITH_WAIVER');
  assert.equal(revision.amountCollected, 1500);
  assert.equal(revision.waivedAmount, 362.09);
  assert.equal(revision.outstandingAmount, 0);
  assert.equal(revision.grandTotal, 1862.09);
  const session = offlineStore.getCollection('table_sessions').find(row => row.id === sessionId);
  assert.equal(session.paymentStatus, 'SETTLED_WITH_WAIVER');
});

test('requires a reason and cashier identity', () => {
  seed();
  assert.throws(() => commercialWaiverModel.recordWaiver({ ...params, reason: '' }), /WAIVER_REASON_REQUIRED/);
  assert.throws(() => commercialWaiverModel.recordWaiver({ ...params, cashierId: null }), /WAIVER_CASHIER_REQUIRED/);
});

test('rejects waivers greater than the remaining balance', () => {
  seed();
  assert.throws(() => commercialWaiverModel.recordWaiver({ ...params, amount: 362.10 }), /WAIVER_EXCEEDS_OUTSTANDING_BALANCE/);
});

test('is idempotent for the same operation id', () => {
  seed();
  const first = commercialWaiverModel.recordWaiver(params);
  const replay = commercialWaiverModel.recordWaiver(params);
  assert.equal(replay.id, first.id);
  assert.equal(commercialWaiverModel.getForSession(sessionId, tenantId).length, 1);
});

test('does not permit a waiver before an invoice is issued', () => {
  seed();
  const revisions = offlineStore.getCollection('bill_revisions');
  revisions[0].invoiceStatus = 'PENDING';
  revisions[0].invoiceNumber = null;
  offlineStore.setCollection('bill_revisions', revisions);
  assert.throws(() => commercialWaiverModel.recordWaiver(params), /WAIVER_REQUIRES_ISSUED_INVOICE/);
});


test('includes a mixed bill when any linked fiscal invoice falls in the selected issue period', () => {
  const start = Date.parse('2026-12-09T00:00:00+05:30');
  const end = Date.parse('2026-12-09T23:59:59.999+05:30');
  const inPeriod = invoice => {
    const timestamp = Date.parse(invoice.issuedAt);
    return Number.isFinite(timestamp) && timestamp >= start && timestamp <= end;
  };
  const mixedBillDocs = [
    { invoiceNumber: 'INV-FOOD', issuedAt: '2026-12-08T22:11:22+05:30' },
    { invoiceNumber: 'INV-BAR', issuedAt: '2026-12-09T12:17:05+05:30' }
  ];
  assert.equal(hasInvoiceIssuedInPeriod(mixedBillDocs, inPeriod), true);
  assert.equal(hasInvoiceIssuedInPeriod([{ issuedAt: '2026-12-08T22:11:22+05:30' }], inPeriod), false);
  assert.equal(hasInvoiceIssuedInPeriod([], inPeriod), false);
});
