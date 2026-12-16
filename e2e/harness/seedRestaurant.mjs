import { randomUUID } from "node:crypto";
import { hashPin, generateDeviceSecret, hashSecret } from "../../server/src/security.mjs";

export function createSeededRng(seed) {
  let a = Number(seed) >>> 0 || 1;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function seedRestaurant(env, { seed = env.seed || 42 } = {}) {
  const { database: db, runId } = env;
  const rng = createSeededRng(seed);
  const tenantId = `tenant_sim_${runId}`;

  const staff = {
    captainA: { id: `st_cap_a_${runId}`, name: "Captain A", roleId: "role-waiter", workspace: "captain", pin: "111111" },
    captainB: { id: `st_cap_b_${runId}`, name: "Captain B", roleId: "role-waiter", workspace: "captain", pin: "222222" },
    chef:     { id: `st_chef_${runId}`,  name: "Chef Sim",  roleId: "role-chef",   workspace: "kds",     pin: "333333" },
    bartender:{ id: `st_bar_${runId}`,   name: "Bar Sim",   roleId: "role-bartender", workspace: "bds",  pin: "444444" },
    cashier:  { id: `st_cash_${runId}`,  name: "Cashier Sim", roleId: "role-cashier", workspace: "cashier", pin: "555555" },
    manager:  { id: `st_mgr_${runId}`,   name: "Manager Sim", roleId: "role-manager", workspace: "manager", pin: "666666" }
  };

  await db.query(
    "INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, $2, $3)",
    [tenantId, `Anchor Sim ${runId}`, `Anchor Sim ${runId} Hospitality LLP`]
  );

  for (const s of Object.values(staff)) {
    await db.query(
      `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')`,
      [s.id, tenantId, s.name, s.roleId, s.workspace, await hashPin(s.pin)]
    );
  }

  // Dining Areas (Non-AC & AC) + 12 Tables
  const areaMainId = `area_main_${runId}`;
  const areaAcId = `area_ac_${runId}`;
  await db.query(
    `INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES
     ($1, $3, 'MAIN', 'Main Hall', 'NON_AC'),
     ($2, $3, 'AC', 'AC Lounge', 'AC')`,
    [areaMainId, areaAcId, tenantId]
  );

  const tables = [];
  for (let i = 1; i <= 12; i++) {
    const id = `tbl_${i}_${runId}`;
    const areaId = i <= 8 ? areaMainId : areaAcId;
    await db.query(
      "INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, $4, $5)",
      [id, tenantId, areaId, `T-${String(i).padStart(2, "0")}`, i]
    );
    tables.push({ id, code: `T-${String(i).padStart(2, "0")}`, number: i, areaId });
  }

  // Inventory & Opening Stock (Ledger + Balance initialized consistently)
  const inventoryItems = [
    { itemCode: "RAW-PANEER", itemName: "Paneer Block", itemType: "RAW_MATERIAL", baseUom: "KG", loc: "LOC-KITCHEN", openingQty: 20 },
    { itemCode: "RAW-CHICKEN", itemName: "Chicken Boneless", itemType: "RAW_MATERIAL", baseUom: "KG", loc: "LOC-KITCHEN", openingQty: 25 },
    { itemCode: "RAW-RICE", itemName: "Basmati Rice", itemType: "RAW_MATERIAL", baseUom: "KG", loc: "LOC-KITCHEN", openingQty: 30 },
    { itemCode: "BAR-MALT", itemName: "Single Malt Whisky", itemType: "LIQUOR", baseUom: "LTR", loc: "LOC-BAR", openingQty: 10 },
    { itemCode: "BAR-GIN", itemName: "Craft Gin", itemType: "LIQUOR", baseUom: "LTR", loc: "LOC-BAR", openingQty: 8 },
    { itemCode: "BAR-BEER", itemName: "Kingfisher Premium 500ml", itemType: "BEER", baseUom: "LTR", loc: "LOC-BAR", openingQty: 24 }
  ];

  const openingOpId = `open_sim_${runId}`;
  await db.query(
    `INSERT INTO anchor_local_stock_operations (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, occurred_at, performed_by)
     VALUES ($1, $2, $3, 'OPENING_BALANCE', 'POSTED', 'OPENING', 'SIM_INIT', NOW(), $4)`,
    [randomUUID(), tenantId, openingOpId, staff.manager.id]
  );

  for (const inv of inventoryItems) {
    await db.query(
      `INSERT INTO anchor_local_inventory (uuid, tenant_id, item_code, item_name, item_type, base_uom, negative_stock_policy)
       VALUES ($1, $2, $3, $4, $5, $6, 'BLOCK')`,
      [randomUUID(), tenantId, inv.itemCode, inv.itemName, inv.itemType, inv.baseUom]
    );
    await db.query(
      `INSERT INTO anchor_local_stock_transactions
       (id, tenant_id, operation_id, transaction_type, status, item_code, item_name, location_code, quantity, uom, reference_type, reference_id, unit_cost, total_cost, performed_by, occurred_at)
       VALUES ($1, $2, $3, 'OPENING_BALANCE', 'POSTED', $4, $5, $6, $7, $8, 'OPENING', 'SIM_INIT', 0, 0, $9, NOW())`,
      [randomUUID(), tenantId, openingOpId, inv.itemCode, inv.itemName, inv.loc, inv.openingQty, inv.baseUom, staff.manager.id]
    );
    await db.query(
      `INSERT INTO anchor_local_stock_balances (id, tenant_id, location_code, item_code, quantity)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), tenantId, inv.loc, inv.itemCode, inv.openingQty]
    );
  }

  // Recipes & Menu Items (Food + Bar)
  const foodCatalog = [
    { itemCode: "FOOD-PANEER", name: "Paneer Tikka", category: "STARTERS", price: 280.25, sku: "RAW-PANEER", qty: 0.25, uom: "KG" },
    { itemCode: "FOOD-CHICKEN", name: "Butter Chicken", category: "MAINS", price: 360.00, sku: "RAW-CHICKEN", qty: 0.30, uom: "KG" },
    { itemCode: "FOOD-BIRYANI", name: "Chicken Biryani", category: "RICE", price: 320.50, sku: "RAW-RICE", qty: 0.25, uom: "KG" }
  ];

  const menuItems = [];
  for (const f of foodCatalog) {
    const menuId = `menu_${f.itemCode.toLowerCase()}_${runId}`;
    const recId = `rec_${f.itemCode.toLowerCase()}_${runId}`;
    await db.query(
      "INSERT INTO anchor_local_recipes (id, tenant_id, recipe_code, recipe_name, menu_item_id, status) VALUES ($1, $2, $3, $4, $5, 'APPROVED')",
      [recId, tenantId, `REC-${f.itemCode}`, f.name, menuId]
    );
    await db.query(
      "INSERT INTO anchor_local_recipe_ingredients (id, recipe_id, tenant_id, inventory_item_code, inventory_item_name, quantity, uom) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [randomUUID(), recId, tenantId, f.sku, f.sku, f.qty, f.uom]
    );
    await db.query(
      `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, variants, linked_inventory_sku, consumption_mode, recipe_id, tax_profile, routing)
       VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, NULL, 'RECIPE', $7, 'GST_5', 'KITCHEN_LINE')`,
      [menuId, tenantId, f.itemCode, f.name, f.category, f.price, recId]
    );
    menuItems.push({ id: menuId, ...f, station: "KITCHEN" });
  }

  const barCatalog = [
    {
      itemCode: "BAR-MALT",
      name: "Single Malt",
      category: "WHISKY",
      price: 550,
      sku: "BAR-MALT",
      mode: "POUR",
      variants: [
        { id: "v30", name: "30 ml", sellingPrice: 300, servingSize: 30, servingUnit: "ML" },
        { id: "v60", name: "60 ml", sellingPrice: 550, servingSize: 60, servingUnit: "ML" }
      ]
    },
    {
      itemCode: "BAR-BEER",
      name: "Kingfisher Premium 500ml",
      category: "BEER",
      price: 220,
      sku: "BAR-BEER",
      mode: "UNIT",
      variants: [
        { id: "v500", name: "500 ml Can", sellingPrice: 220, servingSize: 500, servingUnit: "ML" }
      ]
    }
  ];

  for (const b of barCatalog) {
    const menuId = `menu_${b.itemCode.toLowerCase()}_${runId}`;
    await db.query(
      `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, has_variants, variants, linked_inventory_sku, consumption_mode, recipe_id, tax_profile, routing)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, NULL, 'LIQUOR_VAT', 'BAR')`,
      [menuId, tenantId, b.itemCode, b.name, b.category, b.price, b.variants.length > 0, JSON.stringify(b.variants), b.sku, b.mode]
    );
    menuItems.push({ id: menuId, ...b, station: "BAR" });
  }

  // Open Cash Register
  const registerId = `reg_sim_${runId}`;
  await db.query(
    `INSERT INTO anchor_local_cash_registers (id, tenant_id, register_id, business_unit, status, operator_name, opening_balance, cash_in, expected_closing)
     VALUES ($1, $2, 'REG-SIM', 'RESTAURANT', 'OPEN', $3, 1000, 0, 1000)`,
    [registerId, tenantId, staff.cashier.name]
  );

  // Print Agent & Printers (KITCHEN, BAR, CASHIER)
  const deviceId = `dev_sim_${runId}`;
  const agentId = `POS-SIM-${runId.slice(0, 6)}`;
  const deviceSecret = generateDeviceSecret();
  await db.query(
    `INSERT INTO anchor_local_print_agents (id, tenant_id, device_id, agent_id, credential_hash, status)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE')`,
    [randomUUID(), tenantId, deviceId, agentId, await hashSecret(deviceSecret)]
  );
  for (const st of ["KITCHEN", "BAR", "CASHIER"]) {
    await db.query(
      `INSERT INTO anchor_local_printers (id, tenant_id, name, station, transport, target, agent_id, enabled, auto_print)
       VALUES ($1, $2, $3, $4, 'WINDOWS_SPOOLER', 'VIRTUAL-ESC-POS', $5, TRUE, TRUE)`,
      [randomUUID(), tenantId, `${st} Virtual`, st, agentId]
    );
  }

  return {
    seed,
    rngSample: rng(),
    tenantId,
    staff,
    tables,
    menuItems,
    inventoryItems,
    registerId,
    printAgent: { deviceId, agentId, deviceSecret }
  };
}
