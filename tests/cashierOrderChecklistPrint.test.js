import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCashierOrderChecklistHtml } from '../restaurantos/frontend/capabilities/billing/ui/CashierOrderChecklistPrint.js';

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
  const html = buildCashierOrderChecklistHtml({
    items: [{ name: '<script>alert(1)</script>', quantity: 1 }]
  });
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /No active ordered items found/);
});
