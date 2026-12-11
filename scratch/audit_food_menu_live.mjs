import { runtimeConfig } from '../businessos/platform/cloud/runtimeConfig.js';

const TENANT_ID = 'tenant_h0qc7wf';
const url = runtimeConfig.getSupabaseUrl();
const anonKey = runtimeConfig.getAnonKey();

const auth = await (await fetch(`${url}/functions/v1/pin-login`, {
  method: 'POST',
  headers: { apikey: anonKey, 'Content-Type': 'application/json' },
  body: JSON.stringify({ pin: '333333', tenantId: TENANT_ID })
})).json();
const h = { apikey: anonKey, Authorization: `Bearer ${auth.token}` };

const [m, tc, rec] = await Promise.all([
  fetch(`${url}/rest/v1/kitchen_menu_items?tenant_id=eq.${TENANT_ID}&select=id,item_code,item_name,category,data&order=category.asc,item_name.asc`, { headers: h }).then(x => x.json()),
  fetch(`${url}/rest/v1/tax_configurations?tenant_id=eq.${TENANT_ID}&select=*`, { headers: h }).then(x => x.json()),
  fetch(`${url}/rest/v1/recipes?tenant_id=eq.${TENANT_ID}&select=id,recipe_code,recipe_name,menu_item_id,status`, { headers: h }).then(x => x.json())
]);

const food = m.filter(x => !(x.item_code || '').startsWith('RC-BAR-') && x.data?.routing !== 'BAR' && x.data?.productionArea !== 'BAR');
console.log(`=== LIVE FOOD ITEMS (${food.length}) ===`);
const byCat = {};
for (const x of food) {
  const c = x.category || 'UNCATEGORIZED';
  if (!byCat[c]) byCat[c] = [];
  const vars = (x.data?.variants || []).map(v => `${v.name}:₹${v.sellingPrice}(AC:${v.sellingPriceAC ?? 'null'},NonAC:${v.sellingPriceNonAC ?? 'null'})`).join(', ');
  const r = rec.find(rp => rp.menu_item_id === x.id || rp.id === x.data?.recipeId);
  byCat[c].push(`${x.item_code} | ${x.item_name} | ₹${x.data?.sellingPrice} | AC=${x.data?.sellingPriceAC ?? 'null'} | NonAC=${x.data?.sellingPriceNonAC ?? 'null'} | mkt=${!!x.data?.isMarketPrice} | status=${x.data?.lifecycleStatus || 'ACTIVE'}${vars ? ` | vars=[${vars}]` : ''}${r ? ` | RECIPE=${r.recipe_code}(${r.status})` : ''}`);
}
for (const [cat, items] of Object.entries(byCat)) {
  console.log(`\n[${cat}] (${items.length})`);
  items.forEach(l => console.log('  ' + l));
}
const unwrap = (obj) => obj?.data?.data?.data || obj?.data?.data || obj?.data || obj;
console.log('\n=== TAX CONFIG ===');
console.log(JSON.stringify(unwrap(tc[0])?.itemTaxMappings || tc[0], null, 2));

