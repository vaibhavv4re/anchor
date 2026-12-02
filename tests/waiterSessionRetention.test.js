import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workspace = readFileSync(
  new URL('../restaurantos/frontend/capabilities/guest_service/ui/WaiterWorkspaceView.js', import.meta.url),
  'utf8'
);
const activeSession = readFileSync(
  new URL('../restaurantos/frontend/capabilities/guest_service/ui/ActiveSessionView.js', import.meta.url),
  'utf8'
);

test('ticket status refresh does not replace an open waiter table session', () => {
  assert.match(
    workspace,
    /if\s*\(this\.activeSubView\s*===\s*'my_tables'\s*&&\s*!this\.selectedTableSessionId\s*&&\s*this\.rootMount\)/
  );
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
