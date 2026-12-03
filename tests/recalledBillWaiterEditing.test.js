import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { billRevisionModel } from '../businessos/platform/billing/billRevisionModel.js';

test('waiter resubmits an edited recalled bill as a new immutable revision', () => {
  const sessionId = 'test-recalled-bill-' + Date.now();
  const tenantId = 'tenant_h0qc7wf';
  offlineStore.setCollection('bill_revisions', []);

  const first = billRevisionModel.createRevision({
    sessionId, tenantId, tableNumber: 8, tableCode: 'T-08',
    items: [
      { itemId: 'food-1', itemCode: 'food-1', name: 'Pasta', category: 'FOOD', price: 250, quantity: 2, lineTotal: 500 },
      { itemId: 'bar-1', itemCode: 'bar-1', name: 'Beer', category: 'BEVERAGE', price: 300, quantity: 1, lineTotal: 300 }
    ],
    subtotal: 800, waiterId: 'waiter-1', waiterName: 'Test Waiter'
  });
  assert.equal(first.revisionNumber, 1);
  assert.equal(billRevisionModel.markRevisionRecalled(sessionId).success, true);

  const result = billRevisionModel.resubmitRecalledRevision({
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

test('recalled bill resubmission rejects an empty bill and a non-recalled revision', () => {
  const sessionId = 'test-recalled-guard-' + Date.now();
  const tenantId = 'tenant_h0qc7wf';
  offlineStore.setCollection('bill_revisions', []);
  billRevisionModel.createRevision({
    sessionId, tenantId, tableNumber: 9, tableCode: 'T-09',
    items: [{ itemId: 'food-2', itemCode: 'food-2', name: 'Soup', category: 'FOOD', price: 100, quantity: 1 }],
    subtotal: 100
  });

  assert.equal(
    billRevisionModel.resubmitRecalledRevision({ sessionId, tenantId, items: [{ name: 'Soup', price: 100, quantity: 1 }] }).error,
    'NO_RECALLED_BILL_TO_EDIT'
  );
  billRevisionModel.markRevisionRecalled(sessionId);
  assert.equal(
    billRevisionModel.resubmitRecalledRevision({ sessionId, tenantId, items: [] }).error,
    'BILL_MUST_HAVE_AT_LEAST_ONE_ITEM'
  );
});
