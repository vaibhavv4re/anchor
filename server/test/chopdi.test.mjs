import test from "node:test";
import assert from "node:assert/strict";
import { aggregateChopdiFromRows } from "../src/services/chopdiService.mjs";

test("aggregateChopdiFromRows computes Bar pegs/cans and Retail bottles with Opening/Received/Closing", () => {
  const report = aggregateChopdiFromRows({
    date: "2026-12-15",
    inventoryRows: [
      { item_code: "BAR0129", item_name: "Blenders Pride", category_code: "CAT-BAR-SPIRITS", base_uom: "LTR", data: {} },
      { item_code: "BAR0176-500", item_name: "Kingfisher Mild (500 ml Can)", category_code: "CAT-BAR-BEER", base_uom: "CAN", data: { packSizeMl: 500 } },
      { item_code: "BAR0129-180", item_name: "Blenders Pride (180 ml)", category_code: "CAT-BAR-SPIRITS", base_uom: "BOTTLE", data: { packSizeMl: 180 } }
    ],
    menuRows: [
      {
        item_code: "RC-BAR-157",
        item_name: "Blenders Pride",
        category: "WHISKY",
        consumption_mode: "POUR",
        linked_inventory_sku: "BAR0129",
        variants: [
          { id: "v30", name: "30 ml", servingSize: 30, servingUnit: "ML", consumptionMode: "POUR", linkedInventorySku: "BAR0129" },
          { id: "v60", name: "60 ml", servingSize: 60, servingUnit: "ML", consumptionMode: "POUR", linkedInventorySku: "BAR0129" }
        ]
      },
      {
        item_code: "RC-BAR-196",
        item_name: "Kingfisher Mild",
        category: "PREMIUM BEER",
        consumption_mode: "UNIT",
        linked_inventory_sku: "BAR0176",
        variants: [
          { id: "v500", name: "500 ml", servingSize: 500, servingUnit: "ML", consumptionMode: "UNIT", linkedInventorySku: "BAR0176-500" }
        ]
      }
    ],
    barTickets: [
      {
        id: "BOT-1",
        status: "SERVED",
        payload: {
          items: [
            { itemCode: "RC-BAR-157", name: "Blenders Pride (30 ml)", quantity: 2, status: "SERVED" },
            { itemCode: "RC-BAR-157", name: "Blenders Pride (60 ml)", quantity: 3, status: "READY" },
            { itemCode: "RC-BAR-196", name: "Kingfisher Mild (500 ml)", quantity: 4, status: "SERVED" }
          ]
        }
      }
    ],
    retailSales: [
      {
        id: "rs-1",
        data: {
          status: "COMPLETED",
          items: [
            { itemCode: "BAR0129-180", name: "Blenders Pride (180 ml)", qty: 2, packMl: 180, deductedQty: 2 },
            { itemCode: "BAR0176-500", name: "Kingfisher Mild (500 ml)", qty: 5, packMl: 500, deductedQty: 5 }
          ]
        }
      }
    ],
    stockBalances: [
      { item_code: "BAR0129", location_code: "LOC-BAR", quantity: 1.26 },
      { item_code: "BAR0176-500", location_code: "LOC-BAR", quantity: 6 },
      { item_code: "BAR0129-180", location_code: "LOC-RETAIL", quantity: 3 },
      { item_code: "BAR0176-500", location_code: "LOC-RETAIL", quantity: 13 }
    ],
    txnsFromDate: [
      { item_code: "BAR0129", location_code: "LOC-BAR", transaction_type: "SALE_CONSUMPTION", quantity: -0.24, ist_day: "2026-12-15" },
      { item_code: "BAR0176-500", location_code: "LOC-BAR", transaction_type: "TRANSFER_IN", quantity: 10, ist_day: "2026-12-15" },
      { item_code: "BAR0176-500", location_code: "LOC-BAR", transaction_type: "SALE_CONSUMPTION", quantity: -4, ist_day: "2026-12-15" },
      { item_code: "BAR0129-180", location_code: "LOC-RETAIL", transaction_type: "SALE_CONSUMPTION", quantity: -2, ist_day: "2026-12-15" },
      { item_code: "BAR0176-500", location_code: "LOC-RETAIL", transaction_type: "SALE_CONSUMPTION", quantity: -5, ist_day: "2026-12-15" }
    ]
  });

  const barBp = report.bar.rows.find(r => r.itemCode === "BAR0129");
  assert.equal(barBp.sizes["30"], 2);
  assert.equal(barBp.sizes["60"], 3);
  assert.equal(barBp.soldQty, 0.24);
  assert.equal(barBp.opening, 1.5);
  assert.equal(barBp.closing, 1.26);

  const barKf = report.bar.rows.find(r => r.itemCode === "BAR0176-500");
  assert.equal(barKf.sizes["500"], 4);
  assert.equal(barKf.opening, 0);
  assert.equal(barKf.received, 10);
  assert.equal(barKf.soldQty, 4);
  assert.equal(barKf.closing, 6);

  const retBp = report.retail.rows.find(r => r.itemCode === "BAR0129-180");
  assert.equal(retBp.sizes["180"], 2);
  assert.equal(retBp.opening, 5);
  assert.equal(retBp.closing, 3);

  const retKf = report.retail.rows.find(r => r.itemCode === "BAR0176-500");
  assert.equal(retKf.sizes["500"], 5);
  assert.equal(retKf.opening, 18);
  assert.equal(retKf.closing, 13);
});
