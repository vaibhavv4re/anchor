import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('LAN waiter session updates accept operational milestones without weakening financial guards', () => {
  const source = read('../server/src/localApi.mjs');
  for (const status of ['ORDERS_STARTED', 'ORDERS_CONFIRMED', 'KITCHEN_UPDATES', 'WAITER_REVISION_REQUIRED']) {
    assert.match(source, new RegExp('"'+status+'"'));
  }
  assert.match(source, /TABLE_SESSION_FORBIDDEN/);
  assert.match(source, /BILL_SETTLEMENT_REQUIRED/);
});

test('KDS, BDS, waiter tickets and manual KOT/BOT printing prefer the configured table code', () => {
  const bds = read('../restaurantos/frontend/capabilities/bar/ui/BarDisplaySystemView.js');
  const kds = read('../restaurantos/frontend/capabilities/kitchen/ui/KitchenDisplaySystemView.js');
  const waiterTickets = read('../restaurantos/frontend/capabilities/order_management/ui/ActiveOrdersWidget.js');
  const print = read('../restaurantos/frontend/shared/printing/standardPrint.js');
  assert.match(bds, /tableNumber: t\.tableCode \|\| t\.table_code \|\| t\.tableNumber/);
  assert.match(bds, /tableNumber: ticket\.tableCode \|\| ticket\.table_code \|\| ticket\.tableNumber/);
  assert.match(kds, /t\.tableCode \|\| t\.table_code/);
  assert.match(waiterTickets, /const tableLabel = t\.tableCode \|\| t\.table_code \|\| t\.tableNumber/);
  assert.match(print, /ticket\.tableCode \|\| ticket\.table_code \|\| ticket\.tableNumber/);
});

test('waiter session screen uses the canonical table code for customer-facing labels', () => {
  const source = read('../restaurantos/frontend/capabilities/guest_service/ui/ActiveSessionView.js');
  assert.match(source, /Table \$\{projection\.tableCode \|\| projection\.tableNumber\}/);
  assert.match(source, /s\.tableCode \|\| s\.table_code \|\| s\.tableNumber/);
});
