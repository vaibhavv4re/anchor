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
  assert.doesNotMatch(model, /dg\.cloudAdapter\.update\('kitchen_menu_items'/);
  assert.match(model, /await dg\.update\('kitchen_menu_items', item\.itemCode, savedItem\)/);
  assert.match(model, /const syncStatus = queuedJob/);
  assert.match(model, /const updateKey = record\.itemCode \|\| record\.id/);
  assert.match(model, /dg\.update\('kitchen_menu_items', updateKey, record\)/);
  assert.match(model, /saveItem\(nextItem, \{ sync: false \}\)/);
  assert.match(supabaseClient, /tableName === 'kitchen_menu_items'[\s\S]*item_code=eq\.\$\{id\}/);
});

test('all zero-row PATCH updates fail without falling through to an insert', () => {
  assert.match(
    supabaseClient,
    /if \(Array\.isArray\(data\) && data\.length === 0\)[\s\S]*A PATCH that matched zero rows is never an INSERT/
  );
  assert.match(
    supabaseClient,
    /refusing PATCH-to-INSERT fallback/
  );
  assert.doesNotMatch(
    supabaseClient,
    /return this\.createRecord\(tableName, \{ \.\.\.patch/
  );
});

test('queued kitchen menu updates replay by canonical itemCode, including older queued jobs', () => {
  const gateway = readFileSync(
    new URL('../businessos/platform/data/dataGateway.js', import.meta.url),
    'utf8'
  );
  assert.match(gateway, /_ent === 'kitchen_menu_items'[\s\S]*patch\.itemCode \|\| patch\.item_code/);
  assert.match(gateway, /_ent === 'kitchen_menu_items'[\s\S]*rawPatch\.itemCode \|\| rawPatch\.item_code/);
});

test('Supabase menu columns override stale values in the JSONB mirror on reads', () => {
  const adapter = readFileSync(
    new URL('../businessos/platform/data/adapters/supabaseDataAdapter.js', import.meta.url),
    'utf8'
  );
  assert.match(adapter, /item\.item_name !== undefined && item\.item_name !== null\) item\.itemName = item\.item_name/);
  assert.match(adapter, /item\.description !== undefined && item\.description !== null\) item\.description = item\.description/);
  assert.match(adapter, /item\.selling_price !== undefined && item\.selling_price !== null\) item\.sellingPrice = parseFloat\(item\.selling_price\)/);
});

test('Chef Menu Master exposes a dedicated catch pricing tab wired to the menu model', () => {
  assert.match(menuView, /data-tab="catch-pricing"/);
  assert.match(menuView, /renderCatchPricingTab\(tenantId\)/);
  assert.match(menuView, /kitchenMenuModel\.getMarketPricedItems\(tenantId\)/);
  assert.match(menuView, /const result = await kitchenMenuModel\.updateMarketPrice\(itemId, price/);
  assert.match(menuView, /result\.syncStatus === 'SYNCED'/);
  assert.doesNotMatch(menuView, /gateway\.isOnline && gateway\.cloudAdapter/);
  assert.match(menuView, /inp-catch-name/);
  assert.match(menuView, /inp-catch-description/);
  assert.match(menuView, /Today's Catch \/ Dish Name/);
  assert.match(menuView, /Saving\.\.\./);
  assert.match(menuView, /Enter a selling price greater than zero\./);
  assert.match(menuView, /<button type="button" class="btn-primary btn-save-catch-price"/);
  assert.match(menuView, /event\.preventDefault\(\);[\s\S]*event\.stopPropagation\(\);/);
  assert.match(menuView, /btn\.closest\('tr'\)/);
});
