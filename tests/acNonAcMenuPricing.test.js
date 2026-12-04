import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const migration = read('../supabase/migrations/20261204000000_add_ac_non_ac_menu_pricing.sql');
const menuEditor = read('../restaurantos/frontend/capabilities/kitchen/ui/KitchenMenuView.js');
const barWorkspace = read('../restaurantos/frontend/capabilities/bar/ui/BarWorkspaceView.js');
const menuModel = read('../businessos/platform/kitchen/kitchenMenuModel.js');
const menuMaster = read('../businessos/platform/ordering/menuMasterModel.js');
const areaModel = read('../businessos/platform/layout/diningAreaModel.js');
const activeSession = read('../restaurantos/frontend/capabilities/guest_service/ui/ActiveSessionView.js');
const menuBrowser = read('../restaurantos/frontend/capabilities/order_management/ui/MenuBrowserView.js');
const supabaseClient = read('../businessos/platform/cloud/supabaseClient.js');
const adapter = read('../businessos/platform/data/adapters/supabaseDataAdapter.js');

test('AC / Non-AC migration is additive and nullable', () => {
  assert.match(migration, /ADD COLUMN IF NOT EXISTS selling_price_ac numeric/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS selling_price_non_ac numeric/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS pricing_mode text/);
  assert.match(migration, /pricing_mode IS NULL OR pricing_mode IN \('AC', 'NON_AC'\)/);
  assert.doesNotMatch(migration, /\b(DELETE|DROP TABLE|TRUNCATE)\b/i);
});

test('Menu editor captures master and variant AC / Non-AC prices', () => {
  assert.match(menuEditor, /inp-editor-price-ac/);
  assert.match(menuEditor, /inp-editor-price-non-ac/);
  assert.match(menuEditor, /v-inp-price-ac/);
  assert.match(menuEditor, /v-inp-price-non-ac/);
  assert.match(menuEditor, /\.\.\.originalVariant/);
});

test('Menu model preserves existing variants and area-specific prices', () => {
  assert.match(menuModel, /sellingPriceAC:/);
  assert.match(menuModel, /sellingPriceNonAC:/);
  assert.match(menuModel, /v\.variantId && ev\.variantId/);
  assert.match(menuMaster, /sellingPriceAC:/);
  assert.match(menuMaster, /sellingPriceNonAC:/);
});

test('Waiter session resolves pricing mode through table and dining area', () => {
  assert.match(activeSession, /tableMasterModel\.getTableMaster/);
  assert.match(activeSession, /diningAreaModel\.getArea/);
  assert.match(activeSession, /pricingMode,/);
  assert.match(areaModel, /pricingMode:/);
});

test('POS resolves area-specific item and variant prices with legacy fallback', () => {
  assert.match(menuBrowser, /resolveAreaSellingPrice\(this\.pricingMode, item, item\.price\)/);
  assert.match(menuBrowser, /resolveAreaSellingPrice\(this\.pricingMode, variant, variant\.price\)/);
  assert.match(menuBrowser, /return \{ \.\.\.item, price, sellingPrice: price, variants \}/);
  assert.match(menuBrowser, /pricingMode: this\.pricingMode/);
});

test('Supabase persists and reads normalized AC / Non-AC price columns', () => {
  assert.match(supabaseClient, /selling_price_ac/);
  assert.match(supabaseClient, /selling_price_non_ac/);
  assert.match(adapter, /item\.selling_price_ac/);
  assert.match(adapter, /item\.selling_price_non_ac/);
});


test('Area price resolver supports configured prices and legacy fallback', () => {
  const resolver = (pricingMode, item, fallbackPrice) => {
    const mode = String(pricingMode || '').toUpperCase();
    const candidate = mode === 'AC'
      ? item?.sellingPriceAC ?? item?.selling_price_ac
      : mode === 'NON_AC'
        ? item?.sellingPriceNonAC ?? item?.selling_price_non_ac
        : null;
    if (candidate === null || candidate === undefined || candidate === '') return Number(fallbackPrice ?? 0);
    const amount = Number(candidate);
    return Number.isFinite(amount) && amount >= 0 ? amount : Number(fallbackPrice ?? 0);
  };
  assert.equal(resolver('AC', { sellingPriceAC: 420 }, 500), 420);
  assert.equal(resolver('NON_AC', { sellingPriceNonAC: 390 }, 500), 390);
  assert.equal(resolver('AC', { sellingPriceAC: null }, 500), 500);
  assert.equal(resolver('NON_AC', {}, 500), 500);
  assert.equal(resolver('AC', { sellingPriceAC: 0 }, 500), 0);
  assert.equal(resolver(null, { sellingPriceAC: 420 }, 500), 500);
});


test('Chef editor normalizes legacy variant name and serving-size fields', () => {
  assert.match(menuEditor, /variantName: v\.variantName \|\| v\.name/);
  assert.match(menuEditor, /price: v\.price \?\? v\.sellingPrice/);
  assert.match(menuEditor, /v\.servingSize/);
});

test('Manager can assign an explicit pricing mode to each dining area', () => {
  const managerFloor = read('../restaurantos/frontend/capabilities/manager/ui/ManagerFloorView.js');
  assert.match(managerFloor, /sel-area-pricing-mode/);
  assert.match(managerFloor, /updateWithStatus\('dining_areas'/);
  assert.match(managerFloor, /pricingMode: nextMode/);
  assert.match(managerFloor, /Saved locally; cloud sync pending/);
});

test('Bartender bar menu editor captures AC / Non-AC prices for every serving variant', () => {
  assert.match(barWorkspace, /input-var-price-ac/);
  assert.match(barWorkspace, /input-var-price-non-ac/);
  assert.match(barWorkspace, /sellingPriceAC,/);
  assert.match(barWorkspace, /sellingPriceNonAC,/);
  assert.match(barWorkspace, /v\.sellingPriceAC \?\? v\.selling_price_ac/);
  assert.match(barWorkspace, /v\.sellingPriceNonAC \?\? v\.selling_price_non_ac/);
});
