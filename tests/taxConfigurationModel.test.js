import test from 'node:test';
import assert from 'node:assert/strict';
import { TaxConfigurationModel } from '../businessos/platform/accounting/taxConfigurationModel.js';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';

const model = new TaxConfigurationModel();

test('Anchor liquor menu categories resolve to alcohol tax categories', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const cases = [
    ['SINGLE MALT', 'ALCOHOL_SPIRITS'],
    ['BLENDED SCOTCH & IRISH WHISKY', 'ALCOHOL_SPIRITS'],
    ['BOURBON', 'ALCOHOL_SPIRITS'],
    ['WHISKY', 'ALCOHOL_SPIRITS'],
    ['RUM', 'ALCOHOL_SPIRITS'],
    ['BREEZERS', 'ALCOHOL_SPIRITS'],
    ['COCKTAILS', 'ALCOHOL_SPIRITS'],
    ['PREMIUM BEER', 'ALCOHOL_BEER'],
    ['HOUSE WINES', 'ALCOHOL_WINE'],
    ['MOCKTAILS', 'RESTAURANT_BEVERAGE'],
    ['BEVERAGES', 'RESTAURANT_BEVERAGE']
  ];

  for (const [category, expected] of cases) {
    assert.equal(
      model.resolveCategoryCodeForItem({ category }, config),
      expected,
      category
    );
  }
});

test('category matching is case-insensitive and trims whitespace', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  assert.equal(
    model.resolveCategoryCodeForItem({ category: '  blended scotch & irish whisky  ' }, config),
    'ALCOHOL_SPIRITS'
  );
});

test('explicit item tax category and fiscal classification take precedence over category defaults', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  assert.equal(
    model.resolveCategoryCodeForItem({
      itemCode: 'SKU-1',
      category: 'MOCKTAILS',
      fiscalClassification: 'ALCOHOL'
    }, config),
    'ALCOHOL_SPIRITS'
  );
  assert.equal(
    model.resolveCategoryCodeForItem({
      itemCode: 'SKU-2',
      category: 'WHISKY',
      taxCategoryCode: 'ALCOHOL_BEER'
    }, config),
    'ALCOHOL_BEER'
  );
  config.itemTaxMappings.itemOverrides['SKU-3'] = { taxCategoryCode: 'EXEMPT' };
  assert.equal(
    model.resolveCategoryCodeForItem({
      itemCode: 'SKU-3',
      category: 'WHISKY',
      fiscalClassification: 'ALCOHOL'
    }, config),
    'EXEMPT'
  );
});

test('saved partial tax mappings retain built-in Anchor category mappings', () => {
  const previous = offlineStore.getCollection('tax_configurations');
  try {
    offlineStore.setCollection('tax_configurations', [{
      id: 'taxcfg-tenant_h0qc7wf',
      tenantId: 'tenant_h0qc7wf',
      itemTaxMappings: {
        categoryDefaults: { 'CUSTOM FOOD CATEGORY': 'RESTAURANT_FOOD' },
        itemOverrides: {},
        __default: 'RESTAURANT_FOOD'
      }
    }]);

    const config = model.getTaxConfiguration('tenant_h0qc7wf');
    assert.equal(
      model.resolveCategoryCodeForItem({ category: 'SINGLE MALT' }, config),
      'ALCOHOL_SPIRITS'
    );
    assert.equal(
      model.resolveCategoryCodeForItem({ category: 'CUSTOM FOOD CATEGORY' }, config),
      'RESTAURANT_FOOD'
    );
  } finally {
    offlineStore.setCollection('tax_configurations', previous || []);
  }
});

test('mixed food, mocktail and liquor bill separates fiscal sections and applies service charge to the entire bill', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: true,
    items: [
      { itemCode: 'FOOD-1', name: 'Food item', category: 'BREADS', price: 100, quantity: 1 },
      { itemCode: 'MOCK-1', name: 'Mocktail', category: 'MOCKTAILS', price: 100, quantity: 1 },
      { itemCode: 'LIQ-1', name: 'Single malt', category: 'SINGLE MALT', price: 100, quantity: 1 }
    ]
  });

  assert.equal(result.fiscalSections.find(section => section.section === 'FOOD').subtotal, 200);
  assert.equal(result.fiscalSections.find(section => section.section === 'BAR').subtotal, 100);
  assert.equal(result.fiscalSections.find(section => section.section === 'BAR').vatAmount, 10);
  assert.equal(result.serviceChargeAmount, 15);
  assert.equal(result.charges.length, 1);
  assert.equal(result.charges[0].amount, 15);
  assert.equal(result.fiscalSections.find(section => section.section === 'FOOD').serviceChargeAmount, 0);
  assert.equal(result.fiscalSections.find(section => section.section === 'BAR').serviceChargeAmount, 0);
  assert.equal(result.cgstAmount, 5);
  assert.equal(result.sgstAmount, 5);
  assert.equal(result.grandTotal, 335);
  assert.equal(result.lineTaxes[2].taxCategoryCode, 'ALCOHOL_SPIRITS');
  assert.equal(result.lineTaxes[2].taxType, 'LIQUOR_VAT');
});

test('custom liquor VAT categories are included in the bill-level service charge', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  config.taxCategories.push({
    code: 'CUSTOM_SPIRIT',
    name: 'Custom Spirit',
    defaultTaxRuleCode: 'LIQUOR-VAT-10'
  });
  config.itemTaxMappings.categoryDefaults.CUSTOM_SPIRIT_MENU = 'CUSTOM_SPIRIT';

  const result = model.computeBillTax({
    config,
    includeServiceCharge: true,
    items: [
      { itemCode: 'FOOD-1', category: 'BREADS', price: 100, quantity: 1 },
      { itemCode: 'LIQ-2', category: 'CUSTOM_SPIRIT_MENU', price: 100, quantity: 1 }
    ]
  });

  const bar = result.fiscalSections.find(section => section.section === 'BAR');
  assert.equal(bar.subtotal, 100);
  assert.equal(bar.serviceChargeAmount, 0);
  assert.equal(result.serviceChargeAmount, 10);
  assert.equal(result.charges.length, 1);
  assert.equal(result.charges[0].amount, 10);
});


test('service charge is absent by default and never attracts GST even with legacy config enabled', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  config.serviceCharge.isGstApplicableOnServiceCharge = true;
  const items = [
    { itemCode: 'FOOD-1', category: 'BREADS', price: 100, quantity: 1 },
    { itemCode: 'LIQ-1', category: 'SINGLE MALT', price: 100, quantity: 1 }
  ];
  const waiterPreview = model.computeBillTax({ config, items, includeServiceCharge: false });
  assert.equal(waiterPreview.serviceChargeAmount, 0);
  assert.equal(waiterPreview.grandTotal, 215);

  const cashierPreview = model.computeBillTax({ config, items, includeServiceCharge: true });
  assert.equal(cashierPreview.serviceChargeAmount, 10);
  assert.equal(cashierPreview.cgstAmount, 2.5);
  assert.equal(cashierPreview.sgstAmount, 2.5);
  assert.equal(cashierPreview.vatAmount, 10);
  assert.equal(cashierPreview.grandTotal, 225);
});

test('cashier percentage discount is additive to waiter discounts on original combined gross and allocated across Food + Bar', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [
      { itemCode: 'FOOD-DISC', category: 'BREADS', price: 4000, quantity: 1 },
      { itemCode: 'BAR-DISC', category: 'SINGLE MALT', price: 2000, quantity: 1 }
    ],
    discountRecords: [
      { discountType: 'WAITER', discountAmount: 300 },
      { discountType: 'CASHIER_PERCENTAGE', discountPercent: 5, discountBase: 6000, discountAmount: 300 }
    ]
  });

  assert.equal(result.grossSales, 6000);
  assert.equal(result.discountsTotal, 600);
  assert.equal(result.taxableAmount, 5400);
  assert.equal(result.fiscalSections.find(section => section.section === 'FOOD').discounts, 400);
  assert.equal(result.fiscalSections.find(section => section.section === 'BAR').discounts, 200);
  assert.equal(result.serviceChargeAmount, 0);
  assert.equal(result.grandTotal, 5400 + result.totalTax);
});

test('bill tax engine rejects total discounts greater than original gross sales', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  assert.throws(() => model.computeBillTax({
    config,
    items: [{ itemCode: 'FOOD-OVER', category: 'BREADS', price: 100, quantity: 1 }],
    discountRecords: [{ discountAmount: 100.01 }]
  }), /TOTAL_DISCOUNTS_CANNOT_EXCEED_GROSS_SALES/);
});


test('bill-level round off rounds payable up once without changing taxable value or tax lines', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [
      { itemCode: 'FOOD-ROUND', category: 'BREADS', price: 100.10, quantity: 1 },
      { itemCode: 'LIQ-ROUND', category: 'SINGLE MALT', price: 100.10, quantity: 1 }
    ]
  });

  assert.equal(result.preRoundGrandTotal, 220.21);
  assert.equal(result.roundOffAmount, 0.79);
  assert.equal(result.grandTotal, 221);
  assert.equal(result.taxableAmount, 200.20);
  assert.equal(result.totalTax, 20.01);
  assert.equal(result.taxLines.reduce((sum, line) => sum + line.amount, 0), result.totalTax);
});

test('whole-rupee bill totals have zero round off and exact section reconciliation', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [{ itemCode: 'FOOD-EXACT', category: 'BREADS', price: 100, quantity: 1 }]
  });
  assert.equal(result.preRoundGrandTotal, 105);
  assert.equal(result.roundOffAmount, 0);
  assert.equal(result.grandTotal, 105);
  assert.equal(result.grandTotal, result.fiscalSections.reduce((sum, section) => sum + section.sectionTotal, 0));
});
