import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOfferScopeOptions,
  filterScopeOptionsByDomain,
  getAvailableExcludeItems
} from '../businessos/platform/offers/offerScopeOptions.js';
import { normalizeOffer, offerAppliesToItem } from '../businessos/platform/offers/offerEngine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const offersViewPath = path.resolve(__dirname, '../restaurantos/frontend/capabilities/offers/ui/OffersAdminView.js');

const MENU_ITEMS = [
  { itemCode: 'MENU-SOU-001', itemName: 'Sopa de Tomate', category: 'SOUPS', menuDomain: 'FOOD', isAvailable: true },
  { itemCode: 'MENU-BRE-001', itemName: 'Butter Naan', category: 'BREADS', menuDomain: 'FOOD', isAvailable: true },
  { itemCode: 'MENU-BRE-002', itemName: 'Garlic Naan', category: 'BREADS', menuDomain: 'FOOD', isAvailable: false },
  { itemCode: 'BAR0001', itemName: 'Old Monk', category: 'RUM', menuDomain: 'BAR', isAvailable: true },
  { itemCode: 'BEV0001', itemName: 'Virgin Mojito', category: 'MOCKTAILS', menuDomain: 'BAR', isAvailable: true },
  // Duplicate code with different case must be collapsed.
  { itemCode: 'bar0001', itemName: 'Old Monk Duplicate', category: 'RUM', menuDomain: 'BAR', isAvailable: true },
  // Missing code must be ignored.
  { itemCode: '', itemName: 'Ghost Item', category: 'SOUPS', menuDomain: 'FOOD' }
];

test('buildOfferScopeOptions dedupes items by code, sorts names and counts categories', () => {
  const options = buildOfferScopeOptions(MENU_ITEMS);
  assert.deepEqual(options.items.map((i) => i.code), ['MENU-BRE-001', 'MENU-BRE-002', 'BAR0001', 'MENU-SOU-001', 'BEV0001']);
  assert.deepEqual(options.categories.map((c) => `${c.value}:${c.count}`), [
    'BREADS:2',
    'MOCKTAILS:1',
    'RUM:1',
    'SOUPS:1'
  ]);
  const naan = options.items.find((i) => i.code === 'MENU-BRE-002');
  assert.equal(naan.available, false);
  assert.equal(naan.domain, 'FOOD');
});

test('buildOfferScopeOptions accepts raw rows and infers domain from routing', () => {
  const options = buildOfferScopeOptions([
    { item_code: 'RAW-1', item_name: 'Paneer Tikka', category: 'STARTERS', routing: 'KITCHEN_LINE' },
    { item_code: 'RAW-2', item_name: 'House G&T', category: 'COCKTAILS', routing: 'BAR_LINE' }
  ]);
  assert.equal(options.items.find((i) => i.code === 'RAW-1').domain, 'FOOD');
  assert.equal(options.items.find((i) => i.code === 'RAW-2').domain, 'BAR');
  assert.equal(buildOfferScopeOptions(null).items.length, 0);
});

test('filterScopeOptionsByDomain narrows items and categories to FOOD or BAR', () => {
  const options = buildOfferScopeOptions(MENU_ITEMS);
  assert.deepEqual(filterScopeOptionsByDomain(options, 'ALL').items.length, options.items.length);

  const food = filterScopeOptionsByDomain(options, 'FOOD');
  assert.deepEqual(food.items.map((i) => i.code).sort(), ['MENU-BRE-001', 'MENU-BRE-002', 'MENU-SOU-001']);
  assert.deepEqual(food.categories.map((c) => c.value), ['BREADS', 'SOUPS']);

  const bar = filterScopeOptionsByDomain(options, 'BAR');
  assert.deepEqual(bar.items.map((i) => i.code).sort(), ['BAR0001', 'BEV0001']);
  assert.deepEqual(bar.categories.map((c) => c.value), ['MOCKTAILS', 'RUM']);
});

test('getAvailableExcludeItems mirrors offer scope matching', () => {
  const options = buildOfferScopeOptions(MENU_ITEMS);

  // No allow-list: every item in the domain can be excluded.
  assert.equal(getAvailableExcludeItems(options, { domain: 'ALL' }).length, 5);
  assert.deepEqual(
    getAvailableExcludeItems(options, { domain: 'FOOD' }).map((i) => i.code).sort(),
    ['MENU-BRE-001', 'MENU-BRE-002', 'MENU-SOU-001']
  );

  // Category allow-list: only items in those categories.
  assert.deepEqual(
    getAvailableExcludeItems(options, { domain: 'ALL', categories: ['breads'] }).map((i) => i.code).sort(),
    ['MENU-BRE-001', 'MENU-BRE-002']
  );

  // Category + explicit item union, still constrained by domain.
  assert.deepEqual(
    getAvailableExcludeItems(options, { domain: 'BAR', categories: ['MOCKTAILS'], itemCodes: ['BAR0001'] }).map((i) => i.code).sort(),
    ['BAR0001', 'BEV0001']
  );
  assert.deepEqual(
    getAvailableExcludeItems(options, { domain: 'FOOD', itemCodes: ['BAR0001'] }),
    []
  );
});

test('picked scope values round-trip through normalizeOffer and the engine scope matcher', () => {
  const options = buildOfferScopeOptions(MENU_ITEMS);
  const pickedCategories = options.categories.filter((c) => c.value === 'BREADS').map((c) => c.value);
  const pickedItems = options.items.filter((i) => i.code === 'BEV0001').map((i) => i.code);
  const pickedExcludes = getAvailableExcludeItems(options, { domain: 'ALL', categories: pickedCategories, itemCodes: pickedItems })
    .filter((i) => i.code === 'MENU-BRE-002')
    .map((i) => i.code);

  const offer = normalizeOffer({
    name: 'Breads & Mojito',
    type: 'PERCENT',
    percent: 10,
    scope: {
      domain: 'ALL',
      categories: pickedCategories,
      itemCodes: pickedItems,
      excludeItemCodes: pickedExcludes,
      pricingModes: ['AC'],
      minLineQty: 1
    }
  });
  assert.deepEqual(offer.scope.categories, ['BREADS']);
  assert.deepEqual(offer.scope.itemCodes, ['BEV0001']);
  assert.deepEqual(offer.scope.excludeItemCodes, ['MENU-BRE-002']);
  assert.deepEqual(offer.scope.pricingModes, ['AC']);

  const ctx = { pricingMode: 'AC' };
  assert.equal(offerAppliesToItem(offer, { itemCode: 'MENU-BRE-001', category: 'BREADS' }, ctx), true);
  assert.equal(offerAppliesToItem(offer, { itemCode: 'MENU-BRE-002', category: 'BREADS' }, ctx), false, 'excluded item skipped');
  assert.equal(offerAppliesToItem(offer, { itemCode: 'BEV0001', category: 'MOCKTAILS' }, ctx), true);
  assert.equal(offerAppliesToItem(offer, { itemCode: 'MENU-SOU-001', category: 'SOUPS' }, ctx), false, 'out of scope');
  assert.equal(offerAppliesToItem(offer, { itemCode: 'MENU-BRE-001', category: 'BREADS' }, { pricingMode: 'NON_AC' }), false, 'pricing mode filtered');
});

test('offer editor renders menu-backed scope pickers instead of free-text scope inputs', () => {
  const src = fs.readFileSync(offersViewPath, 'utf8');
  for (const oldId of ['offer-categories', 'offer-item-codes', 'offer-exclude-item-codes', 'offer-pricing-modes']) {
    assert.doesNotMatch(src, new RegExp(`id="${oldId}"`), `${oldId} free-text input should be gone`);
  }
  assert.match(src, /class="offer-picker" data-picker="\$\{key\}"/);
  assert.match(src, /offer-picker-option-checkbox/);
  assert.match(src, /offer-mode-toggle/);
  assert.match(src, /buildOfferScopeOptions\(this\._loadMenuItems\(\)\)/);
  assert.match(src, /getAvailableExcludeItems\(ctx\.options, state\)/);
  assert.match(src, /categories: scopeState \? \[\.\.\.scopeState\.categories\] : \[\]/);
});
