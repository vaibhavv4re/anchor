import test from 'node:test';
import assert from 'node:assert/strict';
import { TaxInvoicePrintModal } from '../restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js';

test('customer-copy rendering consolidates identical lines without changing quantity or amount', () => {
  const modal = new TaxInvoicePrintModal({ sessionId: 'session-1', provisional: true });
  const html = modal._itemsTableHtml({ items: [] }, [{
    section: 'FOOD',
    label: 'Food',
    subtotal: 300,
    items: [
      { name: 'Paneer Tikka', itemCode: 'PANEER', category: 'FOOD', taxCategoryCode: 'RESTAURANT_FOOD', quantity: 1, price: 150, lineTotal: 150 },
      { name: 'Paneer Tikka', itemCode: 'PANEER', category: 'FOOD', taxCategoryCode: 'RESTAURANT_FOOD', quantity: 1, price: 150, lineTotal: 150 }
    ]
  }]);
  assert.equal((html.match(/Paneer Tikka/g) || []).length, 1);
  assert.match(html, />2<\/td>/);
  assert.match(html, />300\.00<\/td>/);
});

test('customer-copy rendering keeps identical names separate when fiscal treatment differs', () => {
  const modal = new TaxInvoicePrintModal({ sessionId: 'session-1', provisional: true });
  const html = modal._itemsTableHtml({ items: [] }, [{
    section: 'FOOD',
    label: 'Food',
    subtotal: 300,
    items: [
      { name: 'Beverage', itemCode: 'DRINK', category: 'FOOD', taxCategoryCode: 'RESTAURANT_BEVERAGE', quantity: 1, price: 150, lineTotal: 150 },
      { name: 'Beverage', itemCode: 'DRINK', category: 'BAR', taxCategoryCode: 'ALCOHOL_SPIRITS', quantity: 1, price: 150, lineTotal: 150 }
    ]
  }]);
  assert.equal((html.match(/<td style="padding:1\.5px 0;vertical-align:top;">Beverage<\/td>/g) || []).length, 2);
});
