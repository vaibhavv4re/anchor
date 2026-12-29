import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("Retail POS preview excludes service charge from the shared tax calculation", () => {
  const source = read("restaurantos/frontend/capabilities/retail/ui/RetailPosView.js");
  assert.match(source, /computeBillTax\(\{[^}]*includeServiceCharge:\s*false/s);
});

test("Retail sale persistence uses the same no-service-charge total as the POS preview", () => {
  const source = read("businessos/platform/retail/retailSaleModel.js");
  assert.match(source, /computeBillTax\(\{[^}]*includeServiceCharge:\s*false/s);
});
