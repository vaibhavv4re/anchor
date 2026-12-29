import test from "node:test";
import assert from "node:assert/strict";
import { canAccessCollection, isRetailSaleConsumption, isRetailLocationBalance } from "../src/security/collectionPermissions.mjs";

test("Retail Manager can read stock transactions but cannot use general inventory write permissions", () => {
  assert.equal(canAccessCollection("role-retail-manager", "stock_transactions", "GET").allowed, true);
  assert.equal(canAccessCollection("role-retail-manager", "stock_transactions", "POST").allowed, false);
  assert.equal(canAccessCollection("role-retail-manager", "stock_balances", "POST").allowed, false);
  assert.equal(canAccessCollection("role-retail-manager", "stock_balances", "PATCH").allowed, false);
  assert.equal(canAccessCollection("role-retail-manager", "stock_transfers", "POST").allowed, false);
  assert.equal(canAccessCollection("role-inventory", "stock_transactions", "POST").allowed, true);
});

test("Retail sale-consumption validator accepts only posted negative Retail sale movements at LOC-RETAIL", () => {
  const valid = {
    transactionType: "SALE_CONSUMPTION", status: "POSTED",
    referenceType: "RETAIL_SALE", referenceId: "RS-26-27-00001",
    operationId: "cons_retail_corr-1", correlationId: "corr-1",
    itemCode: "WINE-375", locationCode: "LOC-RETAIL", quantity: -0.375
  };
  assert.equal(isRetailSaleConsumption(valid), true);
  assert.equal(isRetailSaleConsumption({ ...valid, locationCode: "LOC-MWH" }), false);
  assert.equal(isRetailSaleConsumption({ ...valid, referenceType: "MANUAL" }), false);
  assert.equal(isRetailSaleConsumption({ ...valid, transactionType: "ADJUSTMENT" }), false);
  assert.equal(isRetailSaleConsumption({ ...valid, quantity: 0.375 }), false);
  assert.equal(isRetailSaleConsumption({ ...valid, operationId: "" }), false);
});

test("Retail balance projection validator requires an item, LOC-RETAIL, and finite quantity", () => {
  assert.equal(isRetailLocationBalance({ itemCode: "WINE-375", locationCode: "LOC-RETAIL", quantity: 4 }), true);
  assert.equal(isRetailLocationBalance({ itemCode: "WINE-375", locationCode: "LOC-MWH", quantity: 4 }), false);
  assert.equal(isRetailLocationBalance({ itemCode: "", locationCode: "LOC-RETAIL", quantity: 4 }), false);
  assert.equal(isRetailLocationBalance({ itemCode: "WINE-375", locationCode: "LOC-RETAIL", quantity: "NaN" }), false);
});
