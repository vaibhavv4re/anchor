import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { sessionModel } from '../businessos/platform/session/sessionModel.js';
import { sessionStateMachine, SessionMilestones } from '../businessos/platform/session/sessionStateMachine.js';
import { tableStateMachine, PhysicalTableStates } from '../businessos/platform/table_state/tableStateMachine.js';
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

test('cashier emergency bill revision appears in waiter session projection without order rows', async () => {
  resetOperationalCollections();
  const session = await sessionModel.createSession({ tableNumber: 91, tenantId, assignedWaiterId: 'cashier-test' });
  const revision = await billRevisionModel.createRevision({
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
  const transitioned = await sessionStateMachine.transitionMilestone(session.id, SessionMilestones.BILL_GENERATED, 'CASHIER');
  assert.equal(transitioned.success, true);

  const projection = sessionProjectionService.getSessionProjection(session.id, tenantId);
  assert.equal(projection.orderCount, 0, 'emergency billing must not create order rows');
  assert.equal(projection.itemizedList.length, 2);
  assert.deepEqual(projection.itemizedList.map(item => item.name), ['Test Curry', 'Test Mocktail']);
  assert.equal(projection.grandTotal, revision.grandTotal);
});

test('waiter can close a mistaken empty session and draft sessions remain protected', async () => {
  resetOperationalCollections();
  const empty = await sessionModel.createSession({ tableNumber: 92, tenantId, assignedWaiterId: 'waiter-test' });
  const closed = await sessionStateMachine.transitionMilestone(empty.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(closed.success, true);
  assert.equal(sessionModel.getSession(empty.id, tenantId).status, 'CLOSED');

  const drafted = await sessionModel.createSession({ tableNumber: 93, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('order_drafts', {
    [drafted.id]: { items: [{ itemId: 'draft-1', name: 'Unsent dish', quantity: 1 }] }
  });
  const blockedDraft = await sessionStateMachine.transitionMilestone(drafted.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedDraft.success, false);
  assert.match(blockedDraft.error, /unsent draft items/i);
  assert.equal(sessionModel.getSession(drafted.id, tenantId).status, 'GUESTS_SEATED');
});

test('empty-session close allows empty or fully cancelled historical orders without deleting history', async () => {
  resetOperationalCollections();
  const emptyOrderSession = await sessionModel.createSession({ tableNumber: 94, tenantId, assignedWaiterId: 'waiter-test' });
  const emptyOrder = { id: 'order-empty', sessionId: emptyOrderSession.id, tenantId, items: [], subtotal: 130 };
  offlineStore.setCollection('orders', [emptyOrder]);
  const emptyOrderClose = await sessionStateMachine.transitionMilestone(emptyOrderSession.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(emptyOrderClose.success, true);
  assert.equal(offlineStore.getCollection('orders').some(row => row.id === 'order-empty'), true);

  resetOperationalCollections();
  const cancelledSession = await sessionModel.createSession({ tableNumber: 96, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('orders', [{
    id: 'order-cancelled', sessionId: cancelledSession.id, tenantId, subtotal: 130,
    items: [{ lineItemId: 'line-cancelled', name: 'Cancelled dish', price: 130, quantity: 1, itemStatus: 'CANCELLED' }]
  }]);
  offlineStore.setCollection('tickets', [{
    id: 'ticket-cancelled', sessionId: cancelledSession.id, tenantId, status: 'CANCELLED',
    items: [{ lineItemId: 'line-cancelled', name: 'Cancelled dish', itemStatus: 'CANCELLED' }]
  }]);
  const cancelledClose = await sessionStateMachine.transitionMilestone(cancelledSession.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(cancelledClose.success, true);
  assert.equal(offlineStore.getCollection('orders').length, 1, 'historical order row must be retained');
  assert.equal(offlineStore.getCollection('tickets').length, 1, 'historical ticket row must be retained');
});

test('empty-session close remains blocked by active order or ticket items', async () => {
  resetOperationalCollections();
  const ordered = await sessionModel.createSession({ tableNumber: 97, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('orders', [{
    id: 'order-active', sessionId: ordered.id, tenantId,
    items: [{ lineItemId: 'line-active', name: 'Live dish', price: 100, quantity: 1, itemStatus: 'QUEUED' }]
  }]);
  const blockedOrder = await sessionStateMachine.transitionMilestone(ordered.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedOrder.success, false);
  assert.match(blockedOrder.error, /active order items/i);

  resetOperationalCollections();
  const ticketed = await sessionModel.createSession({ tableNumber: 98, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('tickets', [{
    id: 'ticket-active', sessionId: ticketed.id, tenantId, status: 'QUEUED',
    items: [{ lineItemId: 'line-ticket', name: 'Kitchen dish', itemStatus: 'PREPARING' }]
  }]);
  const blockedTicket = await sessionStateMachine.transitionMilestone(ticketed.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedTicket.success, false);
  assert.match(blockedTicket.error, /active KOT\/BOT items/i);
});

test('empty-session close remains blocked when bill revisions, invoices or payments exist', async () => {
  resetOperationalCollections();
  const billed = await sessionModel.createSession({ tableNumber: 95, tenantId, assignedWaiterId: 'waiter-test' });
  await billRevisionModel.createRevision({
    sessionId: billed.id, tenantId, tableNumber: 95, tableCode: billed.tableCode,
    items: [{ itemId: 'bill-1', name: 'Already billed', category: 'FOOD', price: 100, quantity: 1 }],
    subtotal: 100
  });
  const blockedBill = await sessionStateMachine.transitionMilestone(billed.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(blockedBill.success, false);
  assert.match(blockedBill.error, /bill revision/i);

  resetOperationalCollections();
  const invoiced = await sessionModel.createSession({ tableNumber: 99, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('invoices', [{ id: 'invoice-1', sessionId: invoiced.id, tenantId }]);
  assert.match((await sessionStateMachine.transitionMilestone(invoiced.id, SessionMilestones.CLOSED, 'WAITER')).error, /invoice/i);

  resetOperationalCollections();
  const paidActivity = await sessionModel.createSession({ tableNumber: 100, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('payments', [{ id: 'payment-1', sessionId: paidActivity.id, tenantId }]);
  assert.match((await sessionStateMachine.transitionMilestone(paidActivity.id, SessionMilestones.CLOSED, 'WAITER')).error, /payment activity/i);
});

test('stale order header subtotal is not shown when no billable item lines remain', async () => {
  resetOperationalCollections();
  const session = await sessionModel.createSession({ tableNumber: 101, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('orders', [{
    id: 'order-stale-total', sessionId: session.id, tenantId, subtotal: 130,
    items: [{ lineItemId: 'line-voided', name: 'Voided dish', price: 130, quantity: 1, itemStatus: 'VOIDED' }]
  }]);
  const projection = sessionProjectionService.getSessionProjection(session.id, tenantId);
  assert.equal(projection.itemizedList.length, 0);
  assert.equal(projection.subtotal, 0);
  assert.equal(projection.grandTotal, 0);
});

test('cashier builder uses full-screen menu browser with explicit variants and fiscal category selection', async () => {
  const source = readFileSync(new URL('../restaurantos/frontend/capabilities/billing/ui/CashierEmergencyBillModal.js', import.meta.url), 'utf8');
  assert.match(source, /new MenuBrowserView/);
  assert.match(source, /selectedVariantId/);
  assert.match(source, /id="eb-custom-class"/);
  assert.match(source, /value="FOOD"/);
  assert.match(source, /value="BEVERAGE"/);
  assert.match(source, /value="ALCOHOL"/);
  assert.match(source, /width:100vw;height:100vh/);
});


test('paid session closes into cleaning and becomes available after staff marks it clean', async () => {
  resetOperationalCollections();
  const session = await sessionModel.createSession({ tableNumber: 102, tenantId, assignedWaiterId: 'waiter-test' });
  await billRevisionModel.createRevision({
    sessionId: session.id,
    tenantId,
    tableNumber: 102,
    tableCode: session.tableCode,
    items: [{ itemId: 'paid-item', name: 'Paid dish', category: 'FOOD', price: 100, quantity: 1 }],
    subtotal: 100
  });

  const billGenerated = await sessionStateMachine.transitionMilestone(session.id, SessionMilestones.BILL_GENERATED, 'CASHIER');
  assert.equal(billGenerated.success, true);
  const paymentReceived = await sessionStateMachine.transitionMilestone(session.id, SessionMilestones.PAYMENT_RECEIVED, 'CASHIER');
  assert.equal(paymentReceived.success, true);

  const closed = await sessionStateMachine.transitionMilestone(session.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(closed.success, true);
  assert.equal(sessionModel.getSession(session.id, tenantId).status, SessionMilestones.CLOSED);
  assert.equal(sessionModel.getActiveSessionForTable(102, tenantId), null);
  assert.equal(tableStateMachine.getTableRuntimeState(102, tenantId).currentState, PhysicalTableStates.CLEANING);

  const cleaned = tableStateMachine.transitionTableState(102, PhysicalTableStates.AVAILABLE, { actorId: 'WAITER' });
  assert.equal(cleaned.success, true);
  assert.equal(tableStateMachine.getTableRuntimeState(102, tenantId).currentState, PhysicalTableStates.AVAILABLE);
});

test('failed session closure does not permit the floor action to force a cleaning state', async () => {
  resetOperationalCollections();
  const session = await sessionModel.createSession({ tableNumber: 103, tenantId, assignedWaiterId: 'waiter-test' });
  offlineStore.setCollection('order_drafts', {
    [session.id]: { items: [{ itemId: 'draft-protected', name: 'Unsent dish', quantity: 1 }] }
  });

  const closeResult = await sessionStateMachine.transitionMilestone(session.id, SessionMilestones.CLOSED, 'WAITER');
  assert.equal(closeResult.success, false);
  assert.equal(sessionModel.getSession(session.id, tenantId).status, 'GUESTS_SEATED');
  assert.equal(tableStateMachine.getTableRuntimeState(103, tenantId).currentState, PhysicalTableStates.OCCUPIED);
});
