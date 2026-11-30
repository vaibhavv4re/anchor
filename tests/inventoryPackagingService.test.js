import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePackagingDefinition,
  toContentQuantity,
  summarizePackagingStock,
  receivePackagingStock,
  consumePackagingStock,
  convertMeasurement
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
  assert.throws(() => convertMeasurement(1, 'KG', 'LTR'));
});
