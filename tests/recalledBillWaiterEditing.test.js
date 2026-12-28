import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { billRevisionModel } from '../businessos/platform/billing/billRevisionModel.js';
import { sessionModel } from '../businessos/platform/session/sessionModel.js';
import { sessionStateMachine } from '../businessos/platform/session/sessionStateMachine.js';

test('waiter resubmits an edited recalled bill as a new immutable revision', async () => {
  const sessionId = 'test-recalled-bill-' + Date.now();
  const tenantId = 'tenant_h0qc7wf';
  offlineStore.setCollection('bill_revisions', []);

  const first = await billRevisionModel.createRevision({
    sessionId, tenantId, tableNumber: 8, tableCode: 'T-08',
    items: [
      { itemId: 'food-1', itemCode: 'food-1', name: 'Pasta', category: 'FOOD', price: 250, quantity: 2, lineTotal: 500 },
      { itemId: 'bar-1', itemCode: 'bar-1', name: 'Beer', category: 'BEVERAGE', price: 300, quantity: 1, lineTotal: 300 }
    ],
    subtotal: 800, waiterId: 'waiter-1', waiterName: 'Test Waiter'
  });
  assert.equal(first.revisionNumber, 1);
  assert.equal((await billRevisionModel.markRevisionRecalled(sessionId)).success, true);

  const result = await billRevisionModel.resubmitRecalledRevision({
    sessionId, tenantId, waiterId: 'waiter-1', waiterName: 'Test Waiter',
    items: [
      { itemId: 'food-1', itemCode: 'food-1', name: 'Pasta', category: 'FOOD', price: 250, quantity: 1 },
      { itemId: 'bar-1', itemCode: 'bar-1', name: 'Beer', category: 'BEVERAGE', price: 300, quantity: 2 }
    ]
  });

  assert.equal(result.success, true);
  assert.equal(result.revision.revisionNumber, 2);
  assert.equal(result.revision.revisionStatus, 'GENERATED');
  assert.deepEqual(result.revision.items.map(item => item.quantity), [1, 2]);
  assert.equal(result.revision.subtotal, 850);
  const revisions = billRevisionModel.getRevisionsForSession(sessionId, tenantId);
  assert.equal(revisions.length, 2);
  assert.equal(revisions[0].items[0].quantity, 2, 'original revision snapshot must remain unchanged');
});

test('recalled bill resubmission rejects an empty bill and a non-recalled revision', async () => {
  const sessionId = 'test-recalled-guard-' + Date.now();
  const tenantId = 'tenant_h0qc7wf';
  offlineStore.setCollection('bill_revisions', []);
  await billRevisionModel.createRevision({
    sessionId, tenantId, tableNumber: 9, tableCode: 'T-09',
    items: [{ itemId: 'food-2', itemCode: 'food-2', name: 'Soup', category: 'FOOD', price: 100, quantity: 1 }],
    subtotal: 100
  });

  assert.equal(
    (await billRevisionModel.resubmitRecalledRevision({ sessionId, tenantId, items: [{ name: 'Soup', price: 100, quantity: 1 }] })).error,
    'NO_RECALLED_BILL_TO_EDIT'
  );
  await billRevisionModel.markRevisionRecalled(sessionId);
  assert.equal(
    (await billRevisionModel.resubmitRecalledRevision({ sessionId, tenantId, items: [] })).error,
    'BILL_MUST_HAVE_AT_LEAST_ONE_ITEM'
  );
});

test('cashier recall marks the revision using the session tenant and refuses partial recall', async () => {
  const sessionId = 'test-tenant-aware-recall-' + Date.now();
  const tenantId = 'tenant-session-specific';
  offlineStore.setCollection('bill_revisions', []);
  offlineStore.setCollection('table_sessions', []);

  const session = await sessionModel.createSession({
    tableNumber: 11, tenantId, assignedWaiterId: 'waiter-tenant-test'
  });
  // Use the generated session ID so the bill and session are guaranteed to match.
  const revision = await billRevisionModel.createRevision({
    sessionId: session.id, tenantId, tableNumber: 11, tableCode: 'T-11',
    items: [{ itemId: 'tenant-food', itemCode: 'tenant-food', name: 'Rice', price: 120, quantity: 1 }],
    subtotal: 120
  });

  const recalled = await sessionStateMachine.recallBill(session.id, 'Tenant-aware test recall', 'CASHIER');
  assert.equal(recalled.success, true);
  assert.equal(billRevisionModel.getLatestRevisionForSession(session.id, tenantId).revisionStatus, 'RECALLED');
  assert.equal(recalled.session.status, 'WAITER_REVISION_REQUIRED');

  // A missing revision must not transition/unlock a session as if recall succeeded.
  const noBillSession = await sessionModel.createSession({
    tableNumber: 12, tenantId, assignedWaiterId: 'waiter-tenant-test'
  });
  const failedRecall = await sessionStateMachine.recallBill(noBillSession.id, 'No bill exists', 'CASHIER');
  assert.equal(failedRecall.success, false);
  assert.equal(sessionModel.getSession(noBillSession.id, tenantId).status, 'GUESTS_SEATED');
});
