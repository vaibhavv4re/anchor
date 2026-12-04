import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { sessionModel } from '../businessos/platform/session/sessionModel.js';
import { sessionStateMachine, SessionMilestones } from '../businessos/platform/session/sessionStateMachine.js';
import { billRevisionModel } from '../businessos/platform/billing/billRevisionModel.js';
import { sessionProjectionService } from '../businessos/platform/session/sessionProjectionService.js';

const tenantId = 'tenant_h0qc7wf';
const freshId = label => `test-${label}-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;

function resetOperationalCollections() {
  for (const name of ['table_sessions', 'orders', 'tickets', 'bill_revisions', 'invoices', 'payments']) {
    offlineStore.setCollection(name, []);
  }
  offlineStore.setCollection('order_drafts', {});
}

test('cashier emergency bill revision appears in waiter session projection without order rows', () => {
  resetOperationalCollections();
  const session = sessionModel.createSession({ tableNumber: 91, tenantId, assignedWaiterId: 'cashier-test' });
  const revision = billRevisionModel.createRevision({
    sessionId: session.id,
    tenantId,
    tableNumber: 91,
    tableCode: session.tableCode,
    billingSource: 'CASHIER_EMERGENCY',
    createdByRole: 'CASHIER',
    items: [
      { itemId: 'food-1', itemCode: 'food-1', name: 'Test Curry', category: 'FOOD', fiscalClassification: 'FOOD', taxCategoryCode: 'RESTAURANT_FOOD', price: 250, quantity: 2 },
      { itemId: 'bar-1', itemCode: 'bar-1', name: 'Test Mocktail', category: 'MOCKTAILS', fiscalClassification: 'NON_ALCOHOLIC_BEVERAGE', taxCategoryCode: 'RESTAURANT_BEVERAGE', price: 150, quantity: 1 }
    ],
    subtotal: 650
  });
  assert.ok(revision.grandTotal > 0);
  const transitioned = sessionStateMachine.transitionMilestone(session.id, SessionMilestones.BILL_GENERATED, 'CASHIER');
  assert.equal(transitioned.success, true);

  const projection = sessionProjectionService.getSessionProjection(session.id, tenantId);
  assert.equal(projection.orderCount, 0, 'emergency billing must not create order rows');
  assert.equal(projection.itemizedList.length, 2);
  assert.deepEqual(projection.itemizedList.map(item => item.name), ['Test Curry', 'Test Mocktail']);
  assert.equal(projection.grandTotal, revision.grandTotal);
});

test('waiter can close a mistaken empty session and draft sessions remain protected', () => {
  resetOperationalCollections();
  const empty = sessionModel.createSession({ tableNumber: 92, tenantId, assignedWaiterId: 'waiter-test' });
  const closed = sessionStateMachine.transitionMilestone(empty.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(closed.success, true);
  assert.equal(sessionModel.getSession(empty.id, tenantId).status, 'CLOSED');

  const drafted = sessionModel.createSession({ tableNumber: 93, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('order_drafts', {
    [drafted.id]: { items: [{ itemId: 'draft-1', name: 'Unsent dish', quantity: 1 }] }
  });
  const blockedDraft = sessionStateMachine.transitionMilestone(drafted.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedDraft.success, false);
  assert.match(blockedDraft.error, /unsent draft items/i);
  assert.equal(sessionModel.getSession(drafted.id, tenantId).status, 'GUESTS_SEATED');
});

test('empty-session close is blocked when an order or bill revision exists', () => {
  resetOperationalCollections();
  const ordered = sessionModel.createSession({ tableNumber: 94, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('orders', [{ id: 'order-existing', sessionId: ordered.id, tenantId, items: [] }]);
  const blockedOrder = sessionStateMachine.transitionMilestone(ordered.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedOrder.success, false);
  assert.match(blockedOrder.error, /already has an order/i);

  offlineStore.setCollection('orders', []);
  const billed = sessionModel.createSession({ tableNumber: 95, tenantId, assignedWaiterId: 'waiter-test' });
  billRevisionModel.createRevision({
    sessionId: billed.id, tenantId, tableNumber: 95, tableCode: billed.tableCode,
    items: [{ itemId: 'bill-1', name: 'Already billed', category: 'FOOD', price: 100, quantity: 1 }],
    subtotal: 100
  });
  const blockedBill = sessionStateMachine.transitionMilestone(billed.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedBill.success, false);
  assert.match(blockedBill.error, /bill revision/i);
});

test('cashier builder uses full-screen menu browser with explicit variants and fiscal category selection', () => {
  const source = readFileSync(new URL('../restaurantos/frontend/capabilities/billing/ui/CashierEmergencyBillModal.js', import.meta.url), 'utf8');
  assert.match(source, /new MenuBrowserView/);
  assert.match(source, /selectedVariantId/);
  assert.match(source, /id="eb-custom-class"/);
  assert.match(source, /value="FOOD"/);
  assert.match(source, /value="BEVERAGE"/);
  assert.match(source, /value="ALCOHOL"/);
  assert.match(source, /width:100vw;height:100vh/);
});
