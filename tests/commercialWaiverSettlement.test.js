import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { commercialWaiverModel } from '../businessos/platform/billing/commercialWaiverModel.js';
import { billRevisionModel } from '../businessos/platform/billing/billRevisionModel.js';
import { hasInvoiceIssuedInPeriod } from '../businessos/platform/billing/billReportingUtils.js';
import { formatRecordForTable } from '../businessos/platform/cloud/supabaseClient.js';
import { paymentModel } from '../businessos/platform/billing/paymentModel.js';
import { sessionStateMachine, SessionMilestones } from '../businessos/platform/session/sessionStateMachine.js';
import { tableStateMachine, PhysicalTableStates } from '../businessos/platform/table_state/tableStateMachine.js';
import { sessionModel } from '../businessos/platform/session/sessionModel.js';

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


test('projects commercial waiver records to the production Supabase schema', () => {
  const record = {
    id: 'WVR-test-1', tenantId, sessionId, billNumber: 'BILL-TEST',
    invoiceNumbers: ['INV-FOOD', 'INV-BAR'], amount: 362.09,
    reason: 'Customer service recovery', cashierId: 'cashier-1',
    cashierName: 'Test Cashier', status: 'RECORDED',
    operationId: 'waiver-operation-1', createdAt: '2026-12-09T10:00:00.000Z'
  };
  const projected = formatRecordForTable('commercial_waivers', {
    tenantId, payload: record
  });

  assert.equal(projected.id, record.id);
  assert.equal(projected.tenant_id, tenantId);
  assert.equal(projected.session_id, sessionId);
  assert.equal(projected.bill_number, 'BILL-TEST');
  assert.deepEqual(projected.invoice_numbers, ['INV-FOOD', 'INV-BAR']);
  assert.equal(projected.amount, 362.09);
  assert.equal(projected.reason, record.reason);
  assert.equal(projected.cashier_id, 'cashier-1');
  assert.equal(projected.cashier_name, 'Test Cashier');
  assert.equal(projected.waiver_status, 'RECORDED');
  assert.equal(projected.data.operationId, 'waiver-operation-1');
  assert.equal(projected.created_at, record.createdAt);
});

test('uses the latest issued invoice when a newer unissued revision exists', () => {
  seed();
  const revisions = offlineStore.getCollection('bill_revisions');
  revisions[0].revisionNumber = 2;
  revisions[0].revision_number = 2;
  revisions[0].invoiceStatus = 'ISSUED';
  revisions[0].invoiceNumber = 'INV/26-27/ISSUED';
  revisions.push({
    id: 'revision-waiver-draft', tenantId, tenant_id: tenantId,
    sessionId, session_id: sessionId, revisionNumber: 3, revision_number: 3,
    grandTotal: 2200, invoiceStatus: 'NOT_ISSUED',
    invoiceNumber: null, status: 'GENERATED'
  });
  offlineStore.setCollection('bill_revisions', revisions);

  const waiver = commercialWaiverModel.recordWaiver({
    ...params, invoiceNumbers: ['INV/26-27/ISSUED']
  });
  assert.equal(waiver.amount, 362.09);

  const settled = billRevisionModel.markRevisionPaid(sessionId, tenantId);
  assert.equal(settled.id, 'revision-waiver-test');
  assert.equal(settled.paymentStatus, 'SETTLED_WITH_WAIVER');
  assert.equal(settled.grandTotal, 1862.09);

  const saved = offlineStore.getCollection('bill_revisions');
  const draft = saved.find(row => row.id === 'revision-waiver-draft');
  assert.equal(draft.paymentStatus, undefined);
  assert.equal(draft.grandTotal, 2200);
});


test('payment recording is idempotent by operation ID without a cloud marker', () => {
  seed({ collected: 0 });
  const args = {
    sessionId, invoiceNumber: 'INV/26-27/TEST', amount: 1500,
    paymentMethod: 'CASH', receivedBy: 'cashier-1', receivedByName: 'Test Cashier',
    tenantId, settlementId: 'SET-WVR-test', correlationId: 'SET-WVR-test-1',
    operationId: 'SET-WVR-test-1'
  };
  const first = paymentModel.recordPayment(args);
  const replay = paymentModel.recordPayment(args);
  assert.equal(replay.id, first.id);
  assert.equal(paymentModel.getPaymentsForSession(sessionId, tenantId).length, 1);
  assert.equal(paymentModel.getPaymentsForSession(sessionId, tenantId)[0].amount, 1500);
});

test('replaying persisted PAYMENT_RECEIVED repairs table state and closes into CLEANING', () => {
  seed({ collected: 1500 });
  const sessions = offlineStore.getCollection('table_sessions');
  sessions[0].status = SessionMilestones.PAYMENT_RECEIVED;
  sessions[0].tableNumber = 91;
  offlineStore.setCollection('table_sessions', sessions);
  offlineStore.setCollection('table_runtime_states', [{
    tableNumber: 91, currentState: PhysicalTableStates.AVAILABLE
  }]);

  const paid = sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.PAYMENT_RECEIVED, 'cashier-1');
  assert.equal(paid.success, true);
  assert.equal(tableStateMachine.getTableRuntimeState(91).currentState, PhysicalTableStates.PAID_CLEARING);
  const closed = sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.CLOSED, 'cashier-1');
  assert.equal(closed.success, true);
  assert.equal(sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.CLOSED, 'cashier-1').success, true);
  assert.equal(tableStateMachine.getTableRuntimeState(91).currentState, PhysicalTableStates.CLEANING);
  assert.equal(sessionModel.getSession(sessionId, tenantId).status, SessionMilestones.CLOSED);
});


test('partial payment plus waiver can be replayed end-to-end without duplicate money or reopening a closed session', () => {
  seed({ collected: 0 });
  const seededSessions = offlineStore.getCollection('table_sessions');
  seededSessions[0].tableNumber = 1;
  offlineStore.setCollection('table_sessions', seededSessions);
  const settlementId = 'SET-WVR-END-TO-END';
  const paymentArgs = {
    sessionId, invoiceNumber: 'INV/26-27/TEST', amount: 1500,
    paymentMethod: 'CASH', receivedBy: 'cashier-1', receivedByName: 'Test Cashier',
    tenantId, settlementId, correlationId: settlementId + '-1',
    operationId: settlementId + '-1'
  };
  const waiverArgs = {
    ...params, operationId: settlementId + '-WAIVER'
  };

  const firstPayment = paymentModel.recordPayment(paymentArgs);
  const firstWaiver = commercialWaiverModel.recordWaiver(waiverArgs);
  billRevisionModel.markRevisionPaid(sessionId, tenantId);
  assert.equal(sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.PAYMENT_RECEIVED, 'cashier-1').success, true);
  assert.equal(sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.CLOSED, 'cashier-1').success, true);

  const replayPayment = paymentModel.recordPayment(paymentArgs);
  const replayWaiver = commercialWaiverModel.recordWaiver(waiverArgs);
  billRevisionModel.markRevisionPaid(sessionId, tenantId);
  assert.equal(sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.CLOSED, 'cashier-1').success, true);

  assert.equal(replayPayment.id, firstPayment.id);
  assert.equal(replayWaiver.id, firstWaiver.id);
  assert.equal(paymentModel.getPaymentsForSession(sessionId, tenantId).length, 1);
  assert.equal(commercialWaiverModel.getForSession(sessionId, tenantId).length, 1);
  const revision = offlineStore.getCollection('bill_revisions').find(row => row.id === 'revision-waiver-test');
  assert.equal(revision.grandTotal, 1862.09);
  assert.equal(revision.paymentStatus, 'SETTLED_WITH_WAIVER');
  assert.equal(sessionModel.getSession(sessionId, tenantId).status, SessionMilestones.CLOSED);
  assert.equal(tableStateMachine.getTableRuntimeState(1).currentState, PhysicalTableStates.CLEANING);
});
