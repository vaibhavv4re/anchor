import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCashierOrderChecklistHtml, collectActiveChecklistItems } from '../restaurantos/frontend/capabilities/billing/ui/CashierOrderChecklistPrint.js';

test('checklist is non-financial and includes all order statuses and quantities', () => {
  const html = buildCashierOrderChecklistHtml({
    tableLabel: 'AC-05',
    sessionId: 'session-123',
    waiterName: 'Asha',
    printedAt: new Date('2026-12-14T12:00:00Z'),
    items: [
      { name: 'Paneer Tikka', quantity: 2, status: 'SERVED' },
      { name: 'Kingfisher Premium', quantity: 4, status: 'QUEUED' },
      { name: 'Butter Naan', quantity: 3, status: 'PREPARING', notes: 'No butter' }
    ]
  });

  assert.match(html, /ORDER VERIFICATION CHECKLIST/);
  assert.match(html, /INTERNAL COPY · NOT A BILL/);
  assert.match(html, /AC-05/);
  assert.match(html, /Paneer Tikka/);
  assert.match(html, /Kingfisher Premium/);
  assert.match(html, /Butter Naan/);
  assert.match(html, /SERVED/);
  assert.match(html, /QUEUED/);
  assert.match(html, /PREPARING/);
  assert.match(html, /No butter/);
  assert.match(html, /2 ×/);
  assert.match(html, /4 ×/);
  assert.doesNotMatch(html, /₹|GRAND TOTAL|TAXABLE VALUE|SERVICE CHARGE|INVOICE NO|\bRATE\b|\bAMOUNT\b/);
});

test('checklist escapes item text and handles an empty order', () => {
  const escaped = buildCashierOrderChecklistHtml({
    items: [{ name: '<script>alert(1)</script>', quantity: 1 }]
  });
  assert.doesNotMatch(escaped, /<script>/);
  assert.match(escaped, /&lt;script&gt;/);

  const empty = buildCashierOrderChecklistHtml({ items: [] });
  assert.match(empty, /No active ordered items found/);
});

test('active item collection keeps all service states and excludes only cancelled or voided lines', () => {
  const items = collectActiveChecklistItems([
    { status: 'CONFIRMED', items: [
      { name: 'Queued Dish', quantity: 1, itemStatus: 'QUEUED' },
      { name: 'Cooking Dish', quantity: 2, itemStatus: 'PREPARING' },
      { name: 'Ready Dish', quantity: 1, itemStatus: 'READY' },
      { name: 'Served Dish', quantity: 3, itemStatus: 'SERVED' },
      { name: 'Cancelled Dish', quantity: 1, itemStatus: 'CANCELLED' },
      { name: 'Voided Dish', quantity: 1, itemStatus: 'VOIDED' }
    ]},
    { status: 'CANCELLED', items: [{ name: 'Cancelled Order Item', quantity: 1 }] }
  ]);
  assert.deepEqual(items.map(item => item.name), ['Queued Dish', 'Cooking Dish', 'Ready Dish', 'Served Dish']);
});
