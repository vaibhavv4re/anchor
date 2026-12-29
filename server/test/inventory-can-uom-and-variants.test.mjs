import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolveBarConsumption } from "../../businessos/platform/bar/barConsumptionMapping.js";
import { UOM_REGISTRY } from "../../businessos/platform/uom/uomRegistry.js";
import { ORDERED_FILE_MIGRATIONS } from "../src/database.mjs";

test("InventoryWorkspaceView removes #inp-opening-stock crash and wires UOM_REGISTRY + Create Variant", async () => {
  const src = await readFile(
    new URL("../../restaurantos/frontend/capabilities/inventory/ui/InventoryWorkspaceView.js", import.meta.url),
    "utf8"
  );

  assert.equal(
    src.includes("#inp-opening-stock"),
    false,
    "Add Master Item must not query the non-existent #inp-opening-stock input"
  );
  assert.match(src, /_buildUomOptionsHtml\(/);
  assert.match(src, /id="inp-purchase-uom"/);
  assert.match(src, /id="inp-conv-factor"/);
  assert.match(src, /id="inp-content-qty"/);
  assert.match(src, /id="inp-content-uom"/);
  assert.match(src, /id="btn-create-variant-drawer"/);
  assert.match(src, /renderCreateVariantModal\(/);
  assert.ok(UOM_REGISTRY.CAN, "UOM_REGISTRY must include CAN");
  assert.ok(UOM_REGISTRY.BOTTLE, "UOM_REGISTRY must include BOTTLE");
  assert.ok(UOM_REGISTRY.LTR, "UOM_REGISTRY must include LTR");
});

test("resolveBarConsumption deducts CAN as unit count and LTR as litres for Kingfisher variants", () => {
  const menuItem = {
    itemCode: "RC-BAR-197",
    itemName: "Kingfisher Ultra",
    category: "PREMIUM BEER",
    linkedInventorySku: "BAR0177",
    consumptionMode: "UNIT"
  };

  const canVariant = {
    id: "menu-item-rc-bar-197_500_ml",
    name: "500 ml",
    servingSize: 500,
    servingUnit: "ML",
    consumptionMode: "UNIT",
    linkedInventorySku: "BAR0177-500"
  };

  const canResult = resolveBarConsumption(menuItem, canVariant, {
    orderQty: 3,
    inventoryItem: { item_code: "BAR0177-500", base_uom: "CAN" }
  });
  assert.equal(canResult.success, true);
  assert.equal(canResult.inventoryItemCode, "BAR0177-500");
  assert.equal(canResult.baseUom, "CAN");
  assert.equal(canResult.totalDeduction, 3);

  const bottleVariant = {
    id: "menu-item-rc-bar-197_650_ml",
    name: "650 ml",
    servingSize: 650,
    servingUnit: "ML",
    consumptionMode: "UNIT",
    linkedInventorySku: "BAR0177"
  };

  const ltrResult = resolveBarConsumption(menuItem, bottleVariant, {
    orderQty: 2,
    inventoryItem: { item_code: "BAR0177", base_uom: "LTR" }
  });
  assert.equal(ltrResult.success, true);
  assert.equal(ltrResult.inventoryItemCode, "BAR0177");
  assert.equal(ltrResult.baseUom, "LTR");
  assert.equal(ltrResult.totalDeduction, 1.3);
});

test("migration 022 is registered in ORDERED_FILE_MIGRATIONS and guards live balances", async () => {
  assert.ok(
    ORDERED_FILE_MIGRATIONS.includes("022_standardize_kingfisher_can_uom"),
    "ORDERED_FILE_MIGRATIONS must include 022_standardize_kingfisher_can_uom"
  );

  const sql = await readFile(
    new URL("../src/migrations/022_standardize_kingfisher_can_uom.sql", import.meta.url),
    "utf8"
  );
  assert.match(sql, /'BAR0177-500',\s*'BAR0181-500',\s*'BAR0182-500'/);
  assert.match(sql, /base_uom\s*=\s*'CAN'/);
  assert.match(sql, /NOT EXISTS/);
  assert.match(sql, /b\.quantity\s*<>\s*0/);
  assert.match(sql, /'BAR0176-500'/);
  assert.match(sql, /OPENING_BALANCE/);
});
