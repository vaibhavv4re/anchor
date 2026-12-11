/**
 * Controlled Read-Only Export & Import: Production Supabase -> Local Anchor LAN PostgreSQL
 * Usage:
 *   node --env-file=server/.env scratch/migrate_supabase_to_local_pg.mjs           # Dry-run
 *   node --env-file=server/.env scratch/migrate_supabase_to_local_pg.mjs --apply   # Import into local PG
 */
import { createHash } from "node:crypto";
import { runtimeConfig } from "../businessos/platform/cloud/runtimeConfig.js";
import { loadConfig } from "../server/src/config.mjs";
import { createDatabase } from "../server/src/database.mjs";
import { normalizeRoleId, catalogWorkspaceFor } from "../businessos/platform/authorization/roleCatalog.js";

const TENANT_ID = "tenant_h0qc7wf";
const APPLY = process.argv.includes("--apply");

async function fetchSupabaseData() {
  const url = runtimeConfig.getSupabaseUrl();
  const anonKey = runtimeConfig.getAnonKey();
  const pin = process.env.SUPABASE_ADMIN_PIN || "999999";

  const authResp = await fetch(`${url}/functions/v1/pin-login`, {
    method: "POST",
    headers: { apikey: anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ pin, tenantId: TENANT_ID })
  });
  const auth = await authResp.json();
  if (!authResp.ok || !auth.token) {
    throw new Error(`Supabase pin-login failed (${authResp.status}): ${JSON.stringify(auth)}`);
  }

  const h = { apikey: anonKey, Authorization: `Bearer ${auth.token}` };
  const get = async (table, filter = `tenant_id=eq.${TENANT_ID}`) => {
    const r = await fetch(`${url}/rest/v1/${table}?${filter}&select=*&limit=2000`, { headers: h });
    if (!r.ok) {
      const txt = await r.text();
      console.warn(`[skip] ${table}: ${r.status} ${txt}`);
      return [];
    }
    return r.json();
  };

  const [
    tenants, roles, identities, employees, diningAreas, tables,
    menuItems, taxConfigs, invCats, invUoms, storageLocs,
    suppliers, inventory, recipes, recipeIngredients, stockBalances
  ] = await Promise.all([
    get("tenants"),
    get("roles"),
    get("identities"),
    get("employees"),
    get("dining_areas"),
    get("tables_master"),
    get("kitchen_menu_items"),
    get("tax_configurations"),
    get("inventory_categories"),
    get("inventory_uoms"),
    get("storage_locations"),
    get("suppliers"),
    get("inventory"),
    get("recipes"),
    get("recipe_ingredients"),
    get("stock_balances")
  ]);

  return {
    tenants, roles, identities, employees, diningAreas, tables,
    menuItems, taxConfigs, invCats, invUoms, storageLocs,
    suppliers, inventory, recipes, recipeIngredients, stockBalances
  };
}

async function main() {
  console.log(`[migrate] Fetching read-only snapshot from Supabase (${TENANT_ID})...`);
  const src = await fetchSupabaseData();

  console.log("=== SUPABASE SOURCE COUNTS ===");
  for (const [k, v] of Object.entries(src)) {
    console.log(`  ${k.padEnd(18)}: ${Array.isArray(v) ? v.length : 0}`);
  }

  if (!APPLY) {
    console.log("\nDry-run complete. Pass --apply to import into local PostgreSQL.");
    return;
  }

  const cfg = loadConfig();
  const db = createDatabase(cfg.databaseUrl);
  await db.migrate();

  const idByIdentity = new Map((src.identities || []).map(i => [i.id, i]));
  const counts = {};

  try {
    await db.transaction(async (c) => {
      // 0. Archive sample seed staff from restaurant-local so production PINs never collide in /api/auth/login
      const archivedSeed = await c.query(
        `UPDATE anchor_local_staff SET status = 'ARCHIVED' WHERE tenant_id = 'restaurant-local' AND status = 'ACTIVE'`
      );
      counts.archivedSeedStaff = archivedSeed.rowCount || 0;

      // 1. Tenant
      const t = (src.tenants || [])[0] || { tenant_id: TENANT_ID, name: "Anchor Bar & Kitchen" };
      await c.query(
        `INSERT INTO anchor_local_tenants (id, name, legal_name, profile_version, data, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, legal_name=EXCLUDED.legal_name, profile_version=EXCLUDED.profile_version, data=EXCLUDED.data, updated_at=NOW()`,
        [t.tenant_id || TENANT_ID, t.name || "Anchor Bar & Kitchen", t.legal_name || null, t.profile_version || 1, JSON.stringify(t.data || t)]
      );
      counts.tenants = 1;

      // 2. Roles
      counts.roles = 0;
      for (const r of src.roles || []) {
        const rid = normalizeRoleId(r.id);
        await c.query(
          `INSERT INTO anchor_local_roles (id, tenant_id, role_name, workspace, permissions, data, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, NOW())
           ON CONFLICT (tenant_id, id) DO UPDATE SET role_name=EXCLUDED.role_name, workspace=EXCLUDED.workspace, permissions=EXCLUDED.permissions, data=EXCLUDED.data, updated_at=NOW()`,
          [rid, TENANT_ID, r.name || r.role_name || rid, r.workspace || catalogWorkspaceFor(rid), JSON.stringify(r.permissions || []), JSON.stringify(r)]
        );
        counts.roles++;
      }

      // 3. Staff (Employees + SHA-256 Identity PIN hashes)
      counts.staff = 0;
      for (const e of src.employees || []) {
        const ident = idByIdentity.get(e.identity_id) || idByIdentity.get(e.id);
        const rawHash = ident?.pin_hash || null;
        const encodedPin = rawHash && /^[0-9a-f]{64}$/i.test(rawHash)
          ? `sha256$${rawHash.toLowerCase()}`
          : (rawHash || `sha256$${createHash("sha256").update("000000").digest("hex")}`);
        const roleId = normalizeRoleId(e.role_id);
        const ws = e.workspace_default || catalogWorkspaceFor(roleId);
        await c.query(
          `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status, employee_code, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
           ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, role_id=EXCLUDED.role_id, workspace=EXCLUDED.workspace, pin_hash=EXCLUDED.pin_hash, status=EXCLUDED.status, employee_code=EXCLUDED.employee_code, data=EXCLUDED.data`,
          [e.id, TENANT_ID, e.name, roleId, ws, encodedPin, e.status || "ACTIVE", e.employee_code || null, JSON.stringify(e.data || e)]
        );
        counts.staff++;
      }

      // 4. Dining Areas
      counts.diningAreas = 0;
      for (const a of src.diningAreas || []) {
        const pMode = a.pricing_mode || a.data?.pricingMode || null;
        await c.query(
          `INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type, status, sort_order, pricing_mode, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
           ON CONFLICT (id) DO UPDATE SET area_code=EXCLUDED.area_code, area_name=EXCLUDED.area_name, area_type=EXCLUDED.area_type, status=EXCLUDED.status, pricing_mode=EXCLUDED.pricing_mode, data=EXCLUDED.data`,
          [a.id, TENANT_ID, a.area_code || null, a.area_name, a.area_type || null, a.status === "ARCHIVED" ? "ARCHIVED" : "ACTIVE", a.data?.sortOrder || 0, pMode, JSON.stringify(a.data || {})]
        );
        counts.diningAreas++;
      }

      // 5. Tables
      counts.tables = 0;
      for (const tb of src.tables || []) {
        await c.query(
          `INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, seats, shape, status, sort_order, table_number, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
           ON CONFLICT (tenant_id, table_code) DO UPDATE SET area_id=EXCLUDED.area_id, seats=EXCLUDED.seats, shape=EXCLUDED.shape, status=EXCLUDED.status, table_number=EXCLUDED.table_number, data=EXCLUDED.data`,
          [tb.id, TENANT_ID, tb.area_id, tb.table_code, tb.seats || 4, tb.shape || "SQUARE", tb.status || "ACTIVE", tb.data?.sortOrder || 0, tb.data?.tableNumber || null, JSON.stringify(tb.data || {})]
        );
        counts.tables++;
      }

      // 6. Menu Items
      counts.menuItems = 0;
      for (const m of src.menuItems || []) {
        const d = m.data || {};
        const variants = Array.isArray(d.variants) ? d.variants : [];
        await c.query(
          `INSERT INTO anchor_local_menu_items
           (id, tenant_id, item_code, item_name, category, description, selling_price, selling_price_ac, selling_price_non_ac, is_market_price, has_variants, variants, linked_inventory_sku, consumption_mode, recipe_id, tax_profile, dietary_type, routing, availability_status, lifecycle_status, data, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,NOW())
           ON CONFLICT (tenant_id, item_code) DO UPDATE SET
             item_name=EXCLUDED.item_name, category=EXCLUDED.category, description=EXCLUDED.description,
             selling_price=EXCLUDED.selling_price, selling_price_ac=EXCLUDED.selling_price_ac, selling_price_non_ac=EXCLUDED.selling_price_non_ac,
             is_market_price=EXCLUDED.is_market_price, has_variants=EXCLUDED.has_variants, variants=EXCLUDED.variants,
             linked_inventory_sku=EXCLUDED.linked_inventory_sku, consumption_mode=EXCLUDED.consumption_mode, recipe_id=EXCLUDED.recipe_id,
             tax_profile=EXCLUDED.tax_profile, dietary_type=EXCLUDED.dietary_type, routing=EXCLUDED.routing,
             availability_status=EXCLUDED.availability_status, lifecycle_status=EXCLUDED.lifecycle_status, data=EXCLUDED.data, updated_at=NOW()`,
          [
            m.id, TENANT_ID, m.item_code, m.item_name, m.category || "GENERAL", d.description || m.description || null,
            Number(d.sellingPrice ?? m.selling_price ?? 0) || 0,
            m.selling_price_ac ?? d.sellingPriceAC ?? null,
            m.selling_price_non_ac ?? d.sellingPriceNonAC ?? null,
            Boolean(d.isMarketPrice), variants.length > 0, JSON.stringify(variants),
            d.linkedInventorySku || null, d.consumptionMode || null, d.recipeId || m.recipe_id || null,
            d.taxProfile || m.tax_profile || "GST_5", d.dietaryType || m.dietary_type || "VEG",
            d.routing || m.routing || "KITCHEN_LINE", d.availabilityStatus || m.availability_status || "AVAILABLE",
            d.lifecycleStatus || m.lifecycle_status || "ACTIVE", JSON.stringify(d)
          ]
        );
        counts.menuItems++;
      }

      // 7. Tax Configurations
      counts.taxConfigs = 0;
      if ((src.taxConfigs || []).length > 0) {
        const tc = src.taxConfigs[0];
        await c.query(
          `INSERT INTO anchor_local_tax_configurations (id, tenant_id, data, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT (tenant_id) DO UPDATE SET data=EXCLUDED.data, updated_at=NOW()`,
          [tc.id || `taxcfg-${TENANT_ID}`, TENANT_ID, JSON.stringify(tc.data || tc)]
        );
        counts.taxConfigs = 1;
      }

      // 8. Inventory Master & Supporting Tables
      counts.inventory = 0;
      for (const inv of src.inventory || []) {
        await c.query(
          `INSERT INTO anchor_local_inventory
           (uuid, tenant_id, item_code, item_name, item_type, category_code, base_uom, opening_stock, reorder_level, unit_valuation, default_location_code, default_supplier_code, version, status, data, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,NOW())
           ON CONFLICT (tenant_id, item_code) DO UPDATE SET
             item_name=EXCLUDED.item_name, item_type=EXCLUDED.item_type, category_code=EXCLUDED.category_code,
             base_uom=EXCLUDED.base_uom, unit_valuation=EXCLUDED.unit_valuation, status=EXCLUDED.status, data=EXCLUDED.data, updated_at=NOW()`,
          [
            inv.uuid, TENANT_ID, inv.item_code, inv.item_name, inv.item_type || "RAW_MATERIAL",
            inv.category_code || null, inv.base_uom || "KG", Number(inv.opening_stock || 0),
            Number(inv.reorder_level || 0), Number(inv.unit_valuation || 0),
            inv.default_location_code || null, inv.default_supplier_code || null,
            inv.version || 1, inv.status || "ACTIVE", JSON.stringify(inv.data || {})
          ]
        );
        counts.inventory++;
      }

      // 9. Recipes & Recipe Ingredients
      counts.recipes = 0;
      for (const r of src.recipes || []) {
        await c.query(
          `INSERT INTO anchor_local_recipes
           (id, tenant_id, recipe_code, recipe_name, menu_item_id, version, status, yield_quantity, yield_uom, portion_count, total_cost, cost_per_portion, instructions, data, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,NOW())
           ON CONFLICT (tenant_id, recipe_code) DO UPDATE SET
             recipe_name=EXCLUDED.recipe_name, menu_item_id=EXCLUDED.menu_item_id, status=EXCLUDED.status,
             total_cost=EXCLUDED.total_cost, cost_per_portion=EXCLUDED.cost_per_portion, data=EXCLUDED.data, updated_at=NOW()`,
          [
            r.id, TENANT_ID, r.recipe_code, r.recipe_name, r.menu_item_id || null,
            String(r.version || "v1.0"), r.status || "DRAFT", Number(r.yield_quantity || 1),
            r.yield_uom || "PORTION", r.portion_count || 1, Number(r.total_cost || 0),
            Number(r.cost_per_portion || 0), r.instructions || null, JSON.stringify(r.data || {})
          ]
        );
        counts.recipes++;
      }

      counts.recipeIngredients = 0;
      for (const ri of src.recipeIngredients || []) {
        await c.query(
          `INSERT INTO anchor_local_recipe_ingredients
           (id, recipe_id, tenant_id, inventory_item_code, inventory_item_name, item_type, quantity, uom, recipe_wastage_percent, unit_cost_snapshot, line_cost, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
           ON CONFLICT (id) DO UPDATE SET quantity=EXCLUDED.quantity, uom=EXCLUDED.uom, line_cost=EXCLUDED.line_cost, data=EXCLUDED.data`,
          [
            ri.id, ri.recipe_id, TENANT_ID, ri.inventory_item_code, ri.inventory_item_name,
            ri.item_type || "RAW_MATERIAL", Number(ri.quantity || 0), ri.uom || "KG",
            Number(ri.recipe_wastage_percent || 0), Number(ri.unit_cost_snapshot || 0),
            Number(ri.line_cost || 0), JSON.stringify(ri.data || {})
          ]
        );
        counts.recipeIngredients++;
      }

      // 10. Stock Balances
      counts.stockBalances = 0;
      for (const sb of src.stockBalances || []) {
        await c.query(
          `INSERT INTO anchor_local_stock_balances (id, tenant_id, location_code, item_code, quantity, unit_cost, valuation, data, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
           ON CONFLICT (tenant_id, location_code, item_code) DO UPDATE SET quantity=EXCLUDED.quantity, unit_cost=EXCLUDED.unit_cost, valuation=EXCLUDED.valuation, data=EXCLUDED.data, updated_at=NOW()`,
          [sb.id, TENANT_ID, sb.location_code, sb.item_code, Number(sb.quantity || 0), Number(sb.unit_cost || 0), Number(sb.valuation || 0), JSON.stringify(sb.data || {})]
        );
        counts.stockBalances++;
      }
    });

    console.log("\n=== LOCAL POSTGRESQL IMPORT RECONCILIATION ===");
    console.log(JSON.stringify(counts, null, 2));
  } finally {
    await db.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
