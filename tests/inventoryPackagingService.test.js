import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePackagingDefinition,
  toContentQuantity,
  summarizePackagingStock,
  receivePackagingStock,
  consumePackagingStock,
  convertMeasurement,
  buildPackagingSummaries,
  resolveOpeningStockConversion,
  getItemRequestUnitOptions
} from '../businessos/platform/inventory/inventoryPackagingService.js';

const beer = {
  id: 'beer-case-12x650',
  itemCode: 'BAR-BEER-650',
  supplierId: 'SUP-01',
  contentUom: 'ML',
  levels: [
    { id: 'case', unitCode: 'CASE', isPurchaseUnit: true, isStockUnit: true },
    { id: 'bottle', parentId: 'case', unitCode: 'BOTTLE', childQuantity: 12, isStockUnit: true, isSaleUnit: true },
    { id: 'ml', parentId: 'bottle', unitCode: 'ML', childQuantity: 650, isConsumptionUnit: true }
  ]
};

test('case hierarchy converts 5 cases to 60 bottles and 39000 ml', () => {
  assert.equal(toContentQuantity(beer, 5, 'CASE'), 39000);
  assert.equal(toContentQuantity(beer, 60, 'BOTTLE'), 39000);
  const display = summarizePackagingStock(beer, 39000);
  assert.deepEqual(display.map(x => x.quantity), [5, 60, 39000]);
});

test('receipt preserves supplier pack snapshot and content quantity', () => {
  const receipt = receivePackagingStock(beer, 5, 'CASE', { unitCost: 1200 });
  assert.equal(receipt.contentQuantity, 39000);
  assert.equal(receipt.purchaseUnit, 'CASE');
  assert.equal(receipt.packagingSnapshot.levels[1].childQuantity, 12);
});

test('full bottle sale deducts one bottle worth of content', () => {
  const next = consumePackagingStock({ contentQuantity: 39000, packageSizeContent: 650 }, { mode: 'UNIT', quantity: 1 });
  assert.equal(next.contentQuantity, 38350);
  assert.equal(next.summary.fullPackagesEquivalent, 59);
});

test('pour opens a bottle and retains its remainder', () => {
  const next = consumePackagingStock({ contentQuantity: 39000, packageSizeContent: 650 }, { mode: 'POUR', quantity: 330 });
  assert.equal(next.contentQuantity, 38670);
  assert.equal(next.summary.openPackageContent, 320);
});

test('rejects invalid hierarchy and over-consumption', () => {
  assert.throws(() => validatePackagingDefinition({ ...beer, levels: beer.levels.slice(0, 1) }));
  assert.throws(() => consumePackagingStock({ contentQuantity: 650, packageSizeContent: 650 }, { mode: 'UNIT', quantity: 2 }));
});

test('converts compatible units to canonical stock UOM and rejects cross-family conversion', () => {
  assert.equal(convertMeasurement(39000, 'ML', 'LTR'), 39);
  assert.equal(convertMeasurement(25, 'KG', 'G'), 25000);
  assert.equal(convertMeasurement(24, 'PCS', 'BOTTLE'), 24);
  assert.throws(() => convertMeasurement(1, 'KG', 'LTR'));
});

test('buildPackagingSummaries computes Cases and Bottles equivalents from LTR stock', () => {
  const summaries = buildPackagingSummaries({ baseUom: 'LTR', packagingDefinitions: [beer] }, 15.6, 'LTR');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].packOnlySummary, '2 CASE · 24 BOTTLE');
  assert.match(summaries[0].summary, /2 CASE.*24 BOTTLE.*15,600 ML/);
});

test('resolveOpeningStockConversion converts Bar cases/cans/pints and Food sacks cleanly', () => {
  const bottles650 = resolveOpeningStockConversion({
    enteredQty: 4, enteredCost: 2400, costMode: 'PER_PACK',
    baseUom: 'LTR', unitsPerPack: 12, unitSize: 650, unitSizeUom: 'ML'
  });
  assert.equal(bottles650.canonicalQty, 31.2);
  assert.equal(bottles650.totalUnits, 48);
  assert.equal(bottles650.totalCost, 9600);

  const pints330 = resolveOpeningStockConversion({
    enteredQty: 2, enteredCost: 150, costMode: 'PER_UNIT',
    baseUom: 'LTR', unitsPerPack: 12, unitSize: 330, unitSizeUom: 'ML'
  });
  assert.equal(pints330.canonicalQty, 7.92);
  assert.equal(pints330.totalUnits, 24);
  assert.equal(pints330.totalCost, 3600);

  const riceSacks = resolveOpeningStockConversion({
    enteredQty: 5, enteredCost: 1800, costMode: 'PER_PACK',
    baseUom: 'KG', unitsPerPack: 1, unitSize: 25, unitSizeUom: 'KG'
  });
  assert.equal(riceSacks.canonicalQty, 125);
  assert.equal(riceSacks.totalCost, 9000);
});

test('getItemRequestUnitOptions exposes Case, Bottle, extra pack ml, LTR, and ML with exact factors', () => {
  const opts = getItemRequestUnitOptions({ baseUom: 'LTR', packagingDefinitions: [beer] }, [500, 650]);
  const caseOpt = opts.find(o => o.unitLabel === 'CASE');
  const btlOpt = opts.find(o => o.unitLabel === 'BOTTLE');
  const can500 = opts.find(o => o.unitLabel === '500ml');
  assert.equal(caseOpt.factorToBase, 7.8);
  assert.equal(btlOpt.factorToBase, 0.65);
  assert.equal(can500.factorToBase, 0.5);
});
