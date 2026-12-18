import test from 'node:test';
import assert from 'node:assert/strict';
import { TaxInvoicePrintModal, formatTenantAddress, aggregatePrintableItems } from '../restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js';

test('provisional customer copy renders FOOD and BAR fiscal totals separately', () => {
  const modal = Object.create(TaxInvoicePrintModal.prototype);
  const html = modal._fiscalTotalsHtml([
    {
      section: 'FOOD',
      label: 'Food & Non-Alcoholic Beverages',
      items: [{ name: 'Manchurian' }],
      subtotal: 825,
      taxableAmount: 825,
      taxLines: [
        { type: 'CGST', rate: 2.5, amount: 21.88 },
        { type: 'SGST', rate: 2.5, amount: 21.86 }
      ],
      sectionTotal: 868.74
    },
    {
      section: 'BAR',
      label: 'Bar & Liquor (Excise VAT)',
      items: [{ name: 'Jameson' }],
      subtotal: 170,
      taxableAmount: 170,
      taxLines: [{ type: 'LIQUOR_VAT', rate: 10, amount: 17 }],
      sectionTotal: 187
    }
  ], 49.75, 5, 1105.49, [
    { discountType: 'CASHIER_PERCENTAGE', discountPercent: 5, reason: 'Guest courtesy', discountAmount: 49.75 }
  ], 49.75);

  assert.match(html, /Food & Non-Alcoholic Beverages/);
  assert.match(html, /Bar & Liquor \(Excise VAT\)/);
  assert.match(html, /CGST \(2\.5%\)/);
  assert.match(html, /SGST \(2\.5%\)/);
  assert.match(html, /LIQUOR VAT \(10%\)/);
  assert.match(html, /868\.74/);
  assert.match(html, /187\.00/);
  assert.match(html, /SERVICE CHARGE \(5%\)/);
  assert.match(html, /49\.75/);
  assert.match(html, /TOTAL DISCOUNTS:/);
  assert.match(html, /Guest courtesy/);
  assert.match(html, /5%/);
  assert.match(html, /BILL TOTAL:/);
  assert.match(html, /1105\.49/);
  assert.match(html, /ROUND OFF:/);
  assert.match(html, /\+₹0\.51/);
  assert.match(html, /TOTAL PAYABLE:/);
  assert.match(html, /1106\.00/);
  assert.equal((html.match(/SERVICE CHARGE \(5%\)/g) || []).length, 1, 'service charge line must appear exactly once');
});


test('tenant structured address is rendered as text instead of [object Object]', () => {
  assert.equal(
    formatTenantAddress({
      line1: 'Shop 4 & 5, Ocean Heights',
      line2: 'Carter Road',
      city: 'Mumbai',
      state: 'Maharashtra',
      pinCode: '400050',
      country: 'India'
    }),
    'Shop 4 & 5, Ocean Heights, Carter Road, Mumbai, Maharashtra, 400050, India'
  );
  assert.equal(formatTenantAddress('Marine Drive, Mumbai'), 'Marine Drive, Mumbai');
  assert.equal(formatTenantAddress({}, 'Address unavailable'), 'Address unavailable');
  assert.notEqual(formatTenantAddress({ city: 'Mumbai' }), '[object Object]');
});


test('print-only item aggregation combines identical lines without mutating source orders', () => {
  const items = [
    { name: 'Bottled Water (Regular)', quantity: 1, price: 35, lineTotal: 35, taxCategory: 'FOOD' },
    { name: 'Bottled Water (Regular)', quantity: 4, price: 35, lineTotal: 140, taxCategory: 'FOOD' },
    { name: 'Cold Drink (Regular)', quantity: 2, price: 35, lineTotal: 70, variant: 'Regular' },
    { name: 'Cold Drink (Regular)', quantity: 2, price: 35, lineTotal: 70, variant: 'Regular' },
    { name: 'Cold Drink (Regular)', quantity: 1, price: 40, lineTotal: 40, variant: 'Regular' },
    { name: 'Bottled Water (Regular)', quantity: 1, price: 35, lineTotal: 35, taxCategory: 'BAR' }
  ];
  const before = JSON.stringify(items);
  const grouped = aggregatePrintableItems(items);
  assert.equal(JSON.stringify(items), before, 'source order lines must remain unchanged');
  assert.equal(grouped.length, 4);
  assert.deepEqual(
    grouped.map(item => [item.name, item.quantity, item.price, item.lineTotal]),
    [
      ['Bottled Water (Regular)', 5, 35, 175],
      ['Cold Drink (Regular)', 4, 35, 140],
      ['Cold Drink (Regular)', 1, 40, 40],
      ['Bottled Water (Regular)', 1, 35, 35]
    ]
  );
});
