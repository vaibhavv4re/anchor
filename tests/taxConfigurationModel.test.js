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

test('line-scoped offer discount on a BAR line stays in the BAR section and leaves FOOD taxable untouched', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [
      { lineItemId: 'line_1', itemCode: 'FOOD-1', name: 'Food item', category: 'BREADS', price: 500, quantity: 1 },
      { lineItemId: 'line_2', itemCode: 'COCKTAIL-1', name: 'Cocktail', category: 'COCKTAILS', price: 250, quantity: 2 }
    ],
    discountRecords: [
      { discountType: 'OFFER_BOGO', source: 'OFFER', scope: 'LINE', lineItemId: 'line_2', discountAmount: 250 }
    ]
  });

  const food = result.fiscalSections.find(section => section.section === 'FOOD');
  const bar = result.fiscalSections.find(section => section.section === 'BAR');
  assert.equal(result.grossSales, 1000);
  assert.equal(result.discountsTotal, 250);
  assert.equal(food.subtotal, 500);
  assert.equal(food.discounts, 0);
  assert.equal(food.taxableAmount, 500);
  assert.equal(bar.subtotal, 500);
  assert.equal(bar.discounts, 250);
  assert.equal(bar.taxableAmount, 250);
  assert.equal(bar.vatAmount, 25);
  assert.equal(result.cgstAmount, 12.5);
  assert.equal(result.sgstAmount, 12.5);
  assert.equal(result.taxableAmount, 750);
  assert.equal(result.grandTotal, 800);
  assert.equal(bar.items[0].lineItemId, 'line_2');
  assert.equal(bar.items[0].lineDiscount, 250);
  assert.equal(bar.items[0].billDiscount, 0);
  assert.equal(bar.items[0].discount, 250);
  assert.equal(result.lineTaxes[1].lineItemId, 'line_2');
  assert.equal(result.lineTaxes[1].discount, 250);
});

test('bill-scoped cashier discount applies to the post-offer base alongside line-scoped offer discounts', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [
      { lineItemId: 'line_1', itemCode: 'FOOD-1', category: 'BREADS', price: 500, quantity: 1 },
      { lineItemId: 'line_2', itemCode: 'COCKTAIL-1', category: 'COCKTAILS', price: 250, quantity: 2 }
    ],
    discountRecords: [
      { discountType: 'OFFER_BOGO', scope: 'LINE', lineItemId: 'line_2', discountAmount: 250 },
      { discountType: 'CASHIER_PERCENTAGE', discountPercent: 10, discountBase: 750, discountAmount: 75 }
    ]
  });

  const food = result.fiscalSections.find(section => section.section === 'FOOD');
  const bar = result.fiscalSections.find(section => section.section === 'BAR');
  assert.equal(result.grossSales, 1000);
  assert.equal(result.discountsTotal, 325);
  assert.equal(result.taxableAmount, 675);
  assert.equal(food.taxableAmount, 450);
  assert.equal(food.discounts, 50);
  assert.equal(bar.taxableAmount, 225);
  assert.equal(bar.discounts, 275);
  assert.equal(bar.vatAmount, 22.5);
  assert.equal(result.cgstAmount, 11.25);
  assert.equal(result.sgstAmount, 11.25);
  assert.equal(result.totalTax, 45);
  assert.equal(result.grandTotal, 720);
  assert.equal(bar.items[0].lineDiscount, 250);
  assert.equal(bar.items[0].billDiscount, 25);
});

test('service charge is computed on the post-offer discounted base', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const result = model.computeBillTax({
    config,
    includeServiceCharge: true,
    items: [
      { lineItemId: 'line_1', itemCode: 'FOOD-1', category: 'BREADS', price: 500, quantity: 1 },
      { lineItemId: 'line_2', itemCode: 'COCKTAIL-1', category: 'COCKTAILS', price: 250, quantity: 2 }
    ],
    discountRecords: [
      { discountType: 'OFFER_BOGO', scope: 'LINE', lineItemId: 'line_2', discountAmount: 250 }
    ]
  });

  assert.equal(result.serviceChargeAmount, 37.5);
  assert.equal(result.grandTotal, 837.5);
});

test('line-scoped discount records validate their target line', () => {
  const config = model.getDefaultConfiguration('tenant-test');
  const items = [{ lineItemId: 'line_1', itemCode: 'FOOD-1', category: 'BREADS', price: 500, quantity: 1 }];

  assert.throws(() => model.computeBillTax({
    config,
    items,
    discountRecords: [{ scope: 'LINE', lineItemId: 'missing', discountAmount: 100 }]
  }), /LINE_DISCOUNT_TARGET_NOT_FOUND/);

  assert.throws(() => model.computeBillTax({
    config,
    items,
    discountRecords: [{ scope: 'LINE', discountAmount: 100 }]
  }), /LINE_DISCOUNT_REQUIRES_LINE_ITEM_ID/);

  assert.throws(() => model.computeBillTax({
    config,
    items: [
      { lineItemId: 'line_1', itemCode: 'FOOD-1', category: 'BREADS', price: 500, quantity: 1 },
      { lineItemId: 'line_2', itemCode: 'FOOD-2', category: 'BREADS', price: 500, quantity: 1 }
    ],
    discountRecords: [{ scope: 'LINE', lineItemId: 'line_1', discountAmount: 500.01 }]
  }), /LINE_DISCOUNT_EXCEEDS_LINE_TOTAL/);

  assert.throws(() => model.computeBillTax({
    config,
    items: [
      { lineItemId: 'dup', itemCode: 'A', category: 'BREADS', price: 100, quantity: 1 },
      { lineItemId: 'dup', itemCode: 'B', category: 'BREADS', price: 100, quantity: 1 }
    ],
    discountRecords: [{ scope: 'LINE', lineItemId: 'dup', discountAmount: 50 }]
  }), /LINE_DISCOUNT_TARGET_AMBIGUOUS/);

  // A line-scoped discount equal to the line total is allowed (100% free line).
  const free = model.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [{ lineItemId: 'line_free', itemCode: 'FREE-1', category: 'BREADS', price: 200, quantity: 1 }],
    discountRecords: [{ scope: 'LINE', lineItemId: 'line_free', discountAmount: 200 }]
  });
  assert.equal(free.taxableAmount, 0);
  assert.equal(free.totalTax, 0);
  assert.equal(free.fiscalSections.find(section => section.section === 'FOOD').discounts, 200);
});
