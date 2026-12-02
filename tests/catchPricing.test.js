import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACTUAL_ANCHOR_MENU } from '../restaurantos/frontend/capabilities/kitchen/data/actualMenuData.js';

const model = readFileSync(
  new URL('../businessos/platform/kitchen/kitchenMenuModel.js', import.meta.url),
  'utf8'
);
const menuView = readFileSync(
  new URL('../restaurantos/frontend/capabilities/kitchen/ui/KitchenMenuView.js', import.meta.url),
  'utf8'
);
const supabaseClient = readFileSync(
  new URL('../businessos/platform/cloud/supabaseClient.js', import.meta.url),
  'utf8'
);

test('Anchor source menu identifies exactly five catch-priced dishes', () => {
  const catchItems = ACTUAL_ANCHOR_MENU.filter(item => item.isMarketPrice === true);
  assert.equal(catchItems.length, 5);
  assert.deepEqual(
    catchItems.map(item => item.itemCode).sort(),
    ['MENU-IRC-004', 'MENU-IRC-005', 'MENU-IRC-006', 'MENU-SPO-003', 'MENU-WFG-002'].sort()
  );
  assert.ok(catchItems.every(item => item.sellingPrice === 0));
});

test('menu model exposes catch-priced items and rejects zero or invalid prices', () => {
  assert.match(model, /getMarketPricedItems\(tenantId = null\)/);
  assert.match(model, /async updateMarketPrice\(id, price, fields = \{\}\)/);
  assert.match(model, /normalizedPrice <= 0/);
  assert.match(model, /MARKET_PRICE_ITEM_CODES/);
  assert.match(model, /dg\.cloudAdapter\.update\('kitchen_menu_items', item\.itemCode, nextItem\)/);
  assert.match(model, /saveItem\(nextItem, \{ sync: false \}\)/);
  assert.match(supabaseClient, /tableName === 'kitchen_menu_items'[\s\S]*item_code=eq\.\$\{id\}/);
});

test('Chef Menu Master exposes a dedicated catch pricing tab wired to the menu model', () => {
  assert.match(menuView, /data-tab="catch-pricing"/);
  assert.match(menuView, /renderCatchPricingTab\(tenantId\)/);
  assert.match(menuView, /kitchenMenuModel\.getMarketPricedItems\(tenantId\)/);
  assert.match(menuView, /await kitchenMenuModel\.updateMarketPrice\(itemId, price/);
  assert.match(menuView, /inp-catch-name/);
  assert.match(menuView, /inp-catch-description/);
  assert.match(menuView, /Today's Catch \/ Dish Name/);
  assert.match(menuView, /Saving\.\.\./);
  assert.match(menuView, /Enter a selling price greater than zero\./);
});
