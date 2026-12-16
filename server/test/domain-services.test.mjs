import test from "node:test";
import assert from "node:assert/strict";
import { resolveMenuVariant, resolveEffectiveUnitPrice } from "../src/services/menuPricingService.mjs";
import { getCurrentFinancialYear, computeSessionBillPreview, settleSessionAndIssueInvoices } from "../src/services/billingService.mjs";
import { consumeInventoryForReadyTicket } from "../src/services/inventoryService.mjs";

test("menuPricingService resolves AC, Non-AC, fallback, variants, and market price", () => {
  const item = {
    selling_price: 205,
    selling_price_ac: 250,
    selling_price_non_ac: 205,
    is_market_price: false,
    variants: [
      { id: "v1", name: "30 ml", sellingPrice: 120, sellingPriceAC: 140, sellingPriceNonAC: 120 }
    ]
  };
  assert.equal(resolveEffectiveUnitPrice(item, null, "AC"), 250);
  assert.equal(resolveEffectiveUnitPrice(item, null, "NON_AC"), 205);
  assert.equal(resolveEffectiveUnitPrice(item, null, null), 205);

  const v = resolveMenuVariant(item, "30 ml");
  assert.equal(v.id, "v1");
  assert.equal(resolveEffectiveUnitPrice(item, v, "AC"), 140);
  assert.equal(resolveEffectiveUnitPrice(item, v, "NON_AC"), 120);

  const catchItem = { is_market_price: true, selling_price: 0 };
  assert.throws(() => resolveEffectiveUnitPrice(catchItem, null, "AC", null), /MARKET_PRICE_REQUIRED/);
  assert.equal(resolveEffectiveUnitPrice(catchItem, null, "AC", 750), 750);
});

test("getCurrentFinancialYear handles Indian FY Apr-Mar boundary", () => {
  assert.equal(getCurrentFinancialYear(new Date("2026-03-31T12:00:00Z")), "25-26");
  assert.equal(getCurrentFinancialYear(new Date("2026-04-01T12:00:00Z")), "26-27");
});

test("settleSessionAndIssueInvoices splits FOOD and BAR invoices and validates payment sum", async () => {
  const queries = [];
  let seq = 0;
  const mockClient = {
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes("FROM anchor_local_invoices WHERE tenant_id=$1 AND correlation_id=$2")) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM anchor_local_table_sessions")) {
        return { rowCount: 1, rows: [{ id: "sess-1", table_code: "T1", status: "OCCUPIED" }] };
      }
      if (sql.includes("FROM anchor_local_orders")) {
        return {
          rowCount: 1,
          rows: [{
            id: "ord-1",
            payload: {
              items: [
                { itemCode: "MENU-1", itemName: "Dal Tadka", quantity: 1, unitPrice: 225, category: "LENTILS & RICE" },
                { itemCode: "RC-BAR-121", itemName: "Glenfiddich 12 Yr", quantity: 1, unitPrice: 500, category: "SINGLE MALT" }
              ]
            }
          }]
        };
      }
      if (sql.includes("FROM anchor_local_menu_items")) {
        return {
          rowCount: 2,
          rows: [
            { item_code: "MENU-1", category: "LENTILS & RICE", tax_profile: "GST_5", routing: "KITCHEN_LINE" },
            { item_code: "RC-BAR-121", category: "SINGLE MALT", tax_profile: "LIQUOR_VAT", routing: "BAR" }
          ]
        };
      }
      if (sql.includes("FROM anchor_local_tax_configurations")) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM anchor_local_bill_revisions")) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("INSERT INTO anchor_local_invoice_sequences")) {
        seq++;
        return { rowCount: 1, rows: [{ last_seq: seq }] };
      }
      return { rowCount: 1, rows: [] };
    }
  };

  // Reject under-payment
  await assert.rejects(
    () => settleSessionAndIssueInvoices(mockClient, {
      tenantId: "tenant_h0qc7wf",
      actorId: "emp-1",
      sessionId: "sess-1",
      entries: [{ paymentMethod: "CASH", amount: 100 }],
      correlationId: "corr-short-1"
    }),
    /PAYMENT_MISMATCH/
  );

  // Settle exact rounded payable total: 822.50 -> 823.00 (round-off 0.50)
  const res = await settleSessionAndIssueInvoices(mockClient, {
    tenantId: "tenant_h0qc7wf",
    actorId: "emp-1",
    sessionId: "sess-1",
    entries: [{ paymentMethod: "UPI", amount: 823, referenceNo: "UTR123" }],
    correlationId: "corr-exact-1"
  });

  assert.equal(res.replayed, false);
  assert.equal(res.billTotalBeforeRounding, 822.5);
  assert.equal(res.roundOffAmount, 0.5);
  assert.equal(res.grandTotalPayable, 823);
  assert.equal(res.invoices.length, 2);
  assert.deepEqual(res.invoices.map(i => i.billClass), ["FOOD", "BAR"]);
  assert.equal(res.payments.length, 1);
  assert.equal(res.payments[0].paymentMethod, "UPI");
});

test("consumeInventoryForReadyTicket deducts BAR POUR SKU and records stock operation/txn", async () => {
  const insertedOps = [];
  const insertedTxns = [];
  const updatedBals = [];
  const mockClient = {
    async query(sql, params) {
      if (sql.includes("FROM anchor_local_stock_operations")) return { rowCount: 0, rows: [] };
      if (sql.includes("FROM anchor_local_menu_items")) {
        return {
          rowCount: 1,
          rows: [{
            id: "menu-bar-1",
            item_code: "RC-BAR-121",
            item_name: "Glenfiddich 12 Yr",
            category: "SINGLE MALT",
            variants: [{ id: "v60", name: "60 ml", servingSize: 60, servingUnit: "ML" }],
            linked_inventory_sku: "BAR0101",
            consumption_mode: "POUR",
            recipe_id: null,
            routing: "BAR"
          }]
        };
      }
      if (sql.includes("INSERT INTO anchor_local_stock_operations")) { insertedOps.push(params); return { rowCount: 1, rows: [] }; }
      if (sql.includes("INSERT INTO anchor_local_stock_transactions")) { insertedTxns.push(params); return { rowCount: 1, rows: [] }; }
      if (sql.includes("INSERT INTO anchor_local_stock_balances")) { updatedBals.push(params); return { rowCount: 1, rows: [] }; }
      return { rowCount: 0, rows: [] };
    }
  };

  const out = await consumeInventoryForReadyTicket(mockClient, {
    tenantId: "tenant_h0qc7wf",
    actorId: "emp-bar",
    ticket: {
      order_id: "ord-bar-1",
      station: "BAR",
      payload: {
        items: [{ id: "line-1", itemCode: "RC-BAR-121", itemName: "Glenfiddich 12 Yr (60 ml)", variantId: "v60", variantName: "60 ml", quantity: 2 }]
      }
    }
  });

  assert.equal(out.consumedLines, 1);
  assert.equal(out.exceptions, 0);
  assert.equal(insertedOps.length, 1);
  assert.equal(insertedTxns[0][5], "BAR0101"); // item_code
  assert.equal(insertedTxns[0][8], -0.12);     // -2 * 0.06 LTR
  assert.equal(updatedBals[0][4], -0.12);
});

test("computeSessionBillPreview merges partial tax configuration rows with defaults", async () => {
  const mockClient = {
    async query(sql) {
      if (sql.includes("FROM anchor_local_orders")) {
        return {
          rowCount: 1,
          rows: [{
            id: "ord-partial-1",
            payload: { items: [{ itemCode: "MENU-1", itemName: "Dal Tadka", quantity: 1, unitPrice: 200, category: "LENTILS & RICE" }] }
          }]
        };
      }
      if (sql.includes("FROM anchor_local_menu_items")) {
        return { rowCount: 1, rows: [{ item_code: "MENU-1", category: "LENTILS & RICE", tax_profile: "GST_5", routing: "KITCHEN_LINE" }] };
      }
      if (sql.includes("FROM anchor_local_tax_configurations")) {
        return {
          rowCount: 1,
          rows: [{
            data: {
              id: "taxcfg-tenant_h0qc7wf",
              tenantId: "tenant_h0qc7wf",
              itemTaxMappings: { __default: "RESTAURANT_FOOD", categoryDefaults: { "LENTILS & RICE": "RESTAURANT_FOOD" }, itemOverrides: {} }
            }
          }]
        };
      }
      return { rowCount: 0, rows: [] };
    }
  };
  const { items, taxResult } = await computeSessionBillPreview(mockClient, {
    tenantId: "tenant_h0qc7wf",
    sessionId: "sess-partial-1"
  });
  assert.equal(items.length, 1);
  assert.ok(taxResult.grandTotal > 200);
});

test("retailSaleModel converts packMl to LTR for liquor/beer and keeps PCS for unit items", async () => {
  const { retailSaleModel } = await import("../../businessos/platform/retail/retailSaleModel.js");
  assert.equal(retailSaleModel._computeDeductionQty(1, "LTR", 180), 0.18);
  assert.equal(retailSaleModel._computeDeductionQty(2, "LTR", 375), 0.75);
  assert.equal(retailSaleModel._computeDeductionQty(1, "LTR", 750), 0.75);
  assert.equal(retailSaleModel._computeDeductionQty(3, "LTR", 500), 1.5);
  assert.equal(retailSaleModel._computeDeductionQty(2, "PCS", 275), 2);
});

test("resolveBarConsumption respects 330ml, 500ml, and 750ml variant.servingSize in UNIT mode against LTR SKU", async () => {
  const { resolveBarConsumption } = await import("../../businessos/platform/bar/barConsumptionMapping.js");
  const invMaster = [{ item_code: "BAR-CUSTOM-SKU", base_uom: "LTR" }];
  const menuItem = {
    item_code: "BAR-TEST",
    item_name: "Test Beer / Spirit",
    category: "BEER",
    consumption_mode: "UNIT",
    linked_inventory_sku: "BAR-CUSTOM-SKU"
  };

  for (const [ml, qty, expectedLtr] of [[330, 2, 0.66], [500, 1, 0.5], [750, 3, 2.25]]) {
    const res = resolveBarConsumption(
      menuItem,
      { id: `v${ml}`, name: `${ml} ml`, servingSize: ml, servingUnit: "ML" },
      { orderQty: qty, inventoryMaster: invMaster }
    );
    assert.equal(res.success, true, `${ml}ml should resolve cleanly`);
    assert.equal(res.mode, "UNIT");
    assert.equal(res.baseUom, "LTR");
    assert.equal(res.totalDeduction, expectedLtr, `${ml}ml x ${qty} should deduct ${expectedLtr} LTR`);
  }
});
