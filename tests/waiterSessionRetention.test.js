import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WaiterWorkspaceView } from '../restaurantos/frontend/capabilities/guest_service/ui/WaiterWorkspaceView.js';
import { platformEventBus } from '../businessos/platform/events/platformEvents.js';

const activeSession = readFileSync(
  new URL('../restaurantos/frontend/capabilities/guest_service/ui/ActiveSessionView.js', import.meta.url),
  'utf8'
);

test('ticket and order realtime refreshes do not replace an open waiter table session across my_tables, service, or floor views', () => {
  const contentMount = { innerHTML: '<div data-open-session="ts_1">Open Session</div>' };
  const view = new WaiterWorkspaceView({
    authEngine: { getCurrentSession: () => ({ id: 'emp_1', employeeId: 'emp_1', name: 'Waiter 1' }) }
  });

  let badgeUpdates = 0;
  let myTablesRenders = 0;
  let serviceRenders = 0;

  view.rootMount = { querySelector: (sel) => (sel === '#waiter-content-mount' ? contentMount : null) };
  view.updateHeaderBadges = () => { badgeUpdates += 1; };
  view.renderMyTablesView = () => { myTablesRenders += 1; };
  view.renderServiceQueueView = () => { serviceRenders += 1; };

  view.subscribeRealtimeEvents('tenant_retention_test');
  try {
    // 1. Open session retained on my_tables, service, and floor views
    for (const subView of ['my_tables', 'service', 'floor']) {
      view.activeSubView = subView;
      view.selectedTableSessionId = 'ts_1';
      platformEventBus.publish('ticket:status_changed', { ticketId: 'tkt_1', status: 'READY' });
      platformEventBus.publish('ticket:item_status_changed', { ticketId: 'tkt_1', status: 'READY' });
      platformEventBus.publish('order:confirmed', { orderId: 'ord_1' });
      assert.equal(view.selectedTableSessionId, 'ts_1');
      assert.equal(contentMount.innerHTML, '<div data-open-session="ts_1">Open Session</div>');
    }
    assert.equal(badgeUpdates, 9);
    assert.equal(myTablesRenders, 0);
    assert.equal(serviceRenders, 0);

    // 2. When no session is open, my_tables and service views refresh normally
    view.selectedTableSessionId = null;
    view.activeSubView = 'my_tables';
    platformEventBus.publish('ticket:status_changed', { ticketId: 'tkt_2', status: 'READY' });
    assert.equal(myTablesRenders, 1);
    assert.equal(serviceRenders, 0);

    view.activeSubView = 'service';
    platformEventBus.publish('ticket:status_changed', { ticketId: 'tkt_3', status: 'READY' });
    assert.equal(myTablesRenders, 1);
    assert.equal(serviceRenders, 1);
  } finally {
    view.unsubscribeEvents.forEach((unsub) => { if (typeof unsub === 'function') unsub(); });
    view.unsubscribeEvents = [];
  }
});

test('serving an item refreshes the current session without invoking its close callback', () => {
  const serveHandlerStart = activeSession.indexOf("querySelectorAll('.btn-waiter-serve-item')");
  assert.notEqual(serveHandlerStart, -1, 'waiter Serve action should exist');
  const serveHandlerEnd = activeSession.indexOf('// Cancellation request entry point', serveHandlerStart);
  const serveHandler = activeSession.slice(serveHandlerStart, serveHandlerEnd);
  assert.match(serveHandler, /updateTicketItemStatus\([^;]+'SERVED'/);
  assert.match(serveHandler, /this\.updateContent\(\)/);
  assert.doesNotMatch(serveHandler, /this\.onClose\s*\(/);
});
