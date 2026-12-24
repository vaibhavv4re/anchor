import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTableSequence, getTableDisplayLabel } from '../businessos/platform/layout/tableMasterModel.js';
import { allocateSectionDiscountRecords, buildSplitInvoicePrintDocuments, calculateSplitInvoiceTotals } from '../businessos/platform/billing/invoiceModel.js';

test('floor tables sort in natural numeric sequence', () => {
  const tables = [
    { tableNumber: 10, tableCode: 'OD-T-10' },
    { tableNumber: 2, tableCode: 'OD-T-02' },
    { tableNumber: 1, tableCode: 'OD-T-01' },
    { tableNumber: 11, tableCode: 'OD-T-11' }
  ];
  assert.deepEqual(tables.sort(compareTableSequence).map(t => t.tableCode), [
    'OD-T-01', 'OD-T-02', 'OD-T-10', 'OD-T-11'
  ]);
});

test('configured table code is the shared display label', () => {
  assert.equal(getTableDisplayLabel({ tableNumber: 1, tableCode: 'OD-T-01' }), 'OD-T-01');
  assert.equal(getTableDisplayLabel({ tableNumber: 2 }), 'T-02');
  const codeOnly = [{ tableCode: 'OD-T-10' }, { tableCode: 'OD-T-02' }];
  assert.deepEqual(codeOnly.sort(compareTableSequence).map(t => t.tableCode), ['OD-T-02', 'OD-T-10']);

  // The visible suffix must win when the internal/global table number differs.
  const mixedKeys = [
    { tableNumber: 3, tableCode: 'AC-T-08' },
    { tableNumber: 1, tableCode: 'AC-T-02' },
    { tableNumber: 2, tableCode: 'AC-T-01' },
    { tableNumber: 4, tableCode: 'AC-T-10' }
  ];
  assert.deepEqual(mixedKeys.sort(compareTableSequence).map(t => t.tableCode), [
    'AC-T-01', 'AC-T-02', 'AC-T-08', 'AC-T-10'
  ]);
});

test('split invoice totals allocate bill-level service charge exactly once', () => {
  assert.deepEqual(calculateSplitInvoiceTotals(
    { sectionTotal: 100, taxableAmount: 100, serviceChargeAmount: 0 },
    { sectionTotal: 50, taxableAmount: 50, serviceChargeAmount: 0 },
    10
  ), {
    foodGrandTotal: 106.67,
    barGrandTotal: 53.33,
    combinedGrandTotal: 160,
    foodServiceChargeAmount: 6.67,
    barServiceChargeAmount: 3.33
  });
});

test('FOOD and BAR print documents contain only their own items and tax details', () => {
  const invoices = [
    {
      billClass: 'FOOD', documentTitle: 'TAX INVOICE (RESTAURANT)', invoiceNumber: 'POS/26-27/101',
      restaurantName: 'Anchor Restaurant',
      items: [{ name: 'Paneer Tikka', quantity: 1, price: 300, lineTotal: 300 }],
      grossSales: 300, discountsTotal: 30,
      discountRecords: [{ discountType: 'CASHIER_PERCENTAGE', discountPercent: 10, reason: 'Guest courtesy', discountAmount: 30 }],
      taxableAmount: 270, taxLines: [{ type: 'CGST', amount: 7.5 }],
      charges: [{ type: 'SERVICE_CHARGE', amount: 15 }], serviceChargeAmount: 15, grandTotal: 322.5
    },
    {
      billClass: 'BAR', documentTitle: 'BAR BILL (EXCISE VAT)', invoiceNumber: 'BAR/26-27/201',
      restaurantName: 'Anchor Excise',
      items: [{ name: 'Whisky 30ml', quantity: 2, price: 250, lineTotal: 500 }],
      grossSales: 500, taxableAmount: 500, taxLines: [{ type: 'LIQUOR_VAT', amount: 50 }],
      charges: [], serviceChargeAmount: 0, grandTotal: 550
    }
  ];

  const foodOnly = buildSplitInvoicePrintDocuments([invoices[0]], { isPaid: true });
  assert.equal(foodOnly.length, 1);
  assert.equal(foodOnly[0].invoiceNo, 'POS/26-27/101');
  assert.deepEqual(foodOnly[0].items.map(i => i.name), ['Paneer Tikka']);
  assert.deepEqual(foodOnly[0].taxLines.map(t => t.type), ['CGST']);
  assert.equal(foodOnly[0].docTotal, 322.5);
  assert.equal(foodOnly[0].discountRecords[0].reason, 'Guest courtesy');
  assert.equal(foodOnly[0].discountRecords[0].discountAmount, 30);

  const pair = buildSplitInvoicePrintDocuments(invoices);
  assert.equal(pair.length, 2);
  assert.deepEqual(pair[1].items.map(i => i.name), ['Whisky 30ml']);
  assert.equal(pair[1].invoiceNo, 'BAR/26-27/201');
  assert.equal(pair[1].title, 'BAR BILL (EXCISE VAT)');
  assert.deepEqual(pair[1].taxLines.map(t => t.type), ['LIQUOR_VAT']);
  assert.deepEqual(pair[1].charges, []);
  assert.equal(pair[1].docTotal, 550);
});

test('ordinary consolidated invoices are not treated as split fiscal documents', () => {
  assert.deepEqual(buildSplitInvoicePrintDocuments([{ invoiceNumber: 'POS/26-27/99', items: [] }]), []);
});

test('line-scoped offer discounts are allocated only to the fiscal section owning the line', () => {
  const records = [
    { discountType: 'OFFER_BOGO', source: 'OFFER', scope: 'LINE', lineItemId: 'bar_line', discountAmount: 250 },
    { discountType: 'CASHIER_PERCENTAGE', discountPercent: 10, discountAmount: 75 }
  ];
  const foodItems = [{ lineItemId: 'food_line' }];
  const barItems = [{ lineItemId: 'bar_line' }];

  const foodAllocation = allocateSectionDiscountRecords(records, 50, 325, foodItems);
  const barAllocation = allocateSectionDiscountRecords(records, 275, 325, barItems);

  assert.equal(foodAllocation.length, 1);
  assert.equal(foodAllocation[0].discountType, 'CASHIER_PERCENTAGE');
  assert.equal(foodAllocation[0].discountAmount, 50);
  assert.equal(barAllocation.length, 2);
  assert.equal(barAllocation[0].discountType, 'OFFER_BOGO');
  assert.equal(barAllocation[0].discountAmount, 250);
  assert.equal(barAllocation[1].discountType, 'CASHIER_PERCENTAGE');
  assert.equal(barAllocation[1].discountAmount, 25);
});

test('bill-scoped discounts keep legacy proportional allocation when no line-scoped records exist', () => {
  const records = [{ discountType: 'CASHIER_PERCENTAGE', discountAmount: 600 }];
  assert.deepEqual(
    allocateSectionDiscountRecords(records, 400, 600, [{ lineItemId: 'food_line' }]).map(r => r.discountAmount),
    [400]
  );
  assert.deepEqual(
    allocateSectionDiscountRecords(records, 200, 600, [{ lineItemId: 'bar_line' }]).map(r => r.discountAmount),
    [200]
  );
});
