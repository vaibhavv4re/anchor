import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const service = readFileSync(
  new URL('../businessos/platform/ordering/itemTransferService.js', import.meta.url),
  'utf8'
);
const waiterView = readFileSync(
  new URL('../restaurantos/frontend/capabilities/guest_service/ui/ActiveSessionView.js', import.meta.url),
  'utf8'
);
const waiterWorkspace = readFileSync(
  new URL('../restaurantos/frontend/capabilities/guest_service/ui/WaiterWorkspaceView.js', import.meta.url),
  'utf8'
);
const orderDrawer = readFileSync(
  new URL('../restaurantos/frontend/capabilities/order_management/ui/OrderBuilderDrawer.js', import.meta.url),
  'utf8'
);

test('waiter item transfer is restricted to queued production lines', () => {
  assert.match(service, /if\s*\(status\s*!==\s*'QUEUED'\)\s*return\s*\{\s*success:\s*false,\s*error:\s*'ONLY_QUEUED_ITEMS_CAN_BE_MOVED'/);
});

test('transfer requires two distinct active sessions and rejects finalized bills', () => {
  assert.match(service, /sourceSessionId\s*===\s*destinationSessionId/);
  assert.match(service, /SOURCE_SESSION_NOT_TRANSFERABLE/);
  assert.match(service, /DESTINATION_BILL_LOCKED/);
});

test('transfer retains source history and marks the original line as transferred out', () => {
  assert.match(service, /transferStatus:\s*'TRANSFERRED_OUT'/);
  assert.match(service, /transferredToSessionId:\s*destinationSessionId/);
  assert.match(service, /ORDER_ITEM_TRANSFERRED_OUT/);
  assert.match(service, /ORDER_ITEM_TRANSFERRED_IN/);
});

test('destination receives a new order through the normal KOT/BOT routing pipeline', () => {
  assert.match(service, /orderModel\.createOrder\(/);
  assert.match(service, /await orderModel\.syncConfirmedOrder\(destinationOrder\)/);
  assert.match(service, /transferredFrom/);
});

test('waiter UI exposes Move only for queued items and invokes the transfer service', () => {
  assert.match(waiterView, /isQueued\s*&&\s*!openRequest\s*&&\s*item\.ticketId\s*&&\s*item\.orderId/);
  assert.match(waiterView, /itemTransferService\.transferQueuedItem\(/);
  assert.match(waiterView, /Destination table/);
});

test('whole-session transfer only targets an available same-tenant table and preserves session identity', () => {
  assert.match(service, /async transferSessionToTable\(/);
  assert.match(service, /SOURCE_SESSION_LOCKED/);
  assert.match(service, /DESTINATION_TENANT_MISMATCH/);
  assert.match(service, /DESTINATION_TABLE_OCCUPIED/);
  assert.match(service, /PhysicalTableStates\.AVAILABLE/);
  assert.match(service, /sessionModel\.updateSession\(sessionId, updates, targetTenantId\)/);
});

test('whole-session transfer retags linked orders and KOT/BOT ticket snapshots', () => {
  assert.match(service, /orderModel\.getOrdersForSession\(sessionId, targetTenantId\)/);
  assert.match(service, /tableCode: destination\.tableCode/);
  assert.match(service, /linkedTicketIds/);
  assert.match(service, /SESSION_TABLE_TRANSFERRED/);
  assert.match(service, /session:table_transferred/);
});

test('waiter session header exposes the whole-table transfer action', () => {
  assert.match(waiterView, /id="btn-transfer-session-table"/);
  assert.match(waiterView, /itemTransferService\.transferSessionToTable\(/);
  assert.match(waiterView, /Available destination table/);
});

test('waiter empty-session close button uses backend reconciliation rather than raw order count', () => {
  assert.match(waiterView, /sessionStateMachine\.getEmptySessionCloseStatus\(/);
  assert.match(waiterView, /emptyCloseStatus\.canClose/);
});


test('POS menu lets waiter select active sessions and start sessions on available tables', () => {
  assert.match(waiterWorkspace, /ORDER DESTINATION/);
  assert.match(waiterWorkspace, /Active sessions/);
  assert.match(waiterWorkspace, /Available tables/);
  assert.match(waiterWorkspace, /sessionModel\.createSession\(/);
  assert.match(waiterWorkspace, /tableStateMachine\.getTableRuntimeState\(/);
});

test('POS menu keeps the selected session draft and uses the normal review and dispatch workflow', () => {
  assert.match(waiterWorkspace, /this\.posMenuSessionId/);
  assert.match(waiterWorkspace, /savePosMenuDraft\(/);
  assert.match(waiterWorkspace, /new MenuBrowserView\(/);
  assert.match(waiterWorkspace, /new OrderBuilderDrawer\(/);
  assert.match(waiterWorkspace, /new OrderReviewModal\(/);
  assert.match(waiterWorkspace, /onOrderConfirmed:/);
  assert.match(orderDrawer, /setDraftItems\(/);
});

test('mobile POS cart uses a floating item-count bubble and opens a dismissible bottom sheet', () => {
  assert.match(waiterWorkspace, /id="btn-pos-menu-floating-cart"/);
  assert.match(waiterWorkspace, /pos-menu-floating-cart-count/);
  assert.match(waiterWorkspace, /waiter-pos-menu-drawer-mount\.is-open/);
  assert.match(waiterWorkspace, /aria-expanded/);
  assert.match(waiterWorkspace, /env\(safe-area-inset-bottom\)/);
  assert.match(waiterWorkspace, /if \(event\.target === drawerMount\) closeCart\(\)/);
  assert.match(waiterWorkspace, /drawerToggle\.addEventListener\('click', closeCart\)/);
  assert.match(waiterWorkspace, /refreshFloatingCart\(\)/);
});
