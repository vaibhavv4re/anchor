import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { revalueStockBalance } from "../src/services/inventoryService.mjs";

function makeFakeClient(initialRow) {
  const queries = [];
  const state = { row: { ...initialRow }, audits: [] };
  const client = {
    queries,
    state,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/SELECT id, quantity, unit_cost, valuation, data/i.test(sql)) {
        if (!state.row) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [{ ...state.row }] };
      }
      if (/UPDATE anchor_local_stock_balances/i.test(sql)) {
        state.row.unit_cost = params[0];
        state.row.valuation = params[1];
        state.row.data = JSON.parse(params[2]);
        return { rowCount: 1, rows: [] };
      }
      if (/INSERT INTO anchor_audit_events/i.test(sql)) {
        state.audits.push({
          tenantId: params[0],
          actorId: params[1],
          entityId: params[2],
          details: JSON.parse(params[3])
        });
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };
  return client;
}

test("revalueStockBalance updates unit_cost, valuation, JSONB data, and audit log", async () => {
  const client = makeFakeClient({
    id: "sb-test-1",
    quantity: "22.0000",
    unit_cost: "20.00",
    valuation: "440.00",
    data: { itemCode: "BAR0175-500", locationCode: "LOC-RETAIL", uom: "CAN", unitCost: 20, valuation: 440 }
  });

  const out = await revalueStockBalance(client, {
    tenantId: "tenant_h0qc7wf",
    actorId: "staff-inv-1",
    itemCode: "bar0175-500",
    locationCode: "loc-retail",
    newUnitCost: 250,
    reason: "Corrected opening stock unit cost from 20 to 250",
    idempotencyKey: "test-1"
  });

  assert.equal(out.itemCode, "BAR0175-500");
  assert.equal(out.locationCode, "LOC-RETAIL");
  assert.equal(out.quantity, 22);
  assert.equal(out.previousUnitCost, 20);
  assert.equal(out.unitCost, 250);
  assert.equal(out.previousValuation, 440);
  assert.equal(out.valuation, 5500);

  assert.equal(client.state.row.unit_cost, 250);
  assert.equal(client.state.row.valuation, 5500);
  assert.equal(client.state.row.data.unitCost, 250);
  assert.equal(client.state.row.data.valuation, 5500);
  assert.equal(client.state.audits.length, 1);
  assert.equal(client.state.audits[0].details.reason, "Corrected opening stock unit cost from 20 to 250");
  assert.equal(client.state.audits[0].details.newValuation, 5500);
});

test("revalueStockBalance rejects negative cost and missing reason", async () => {
  const client = makeFakeClient({
    id: "sb-test-1",
    quantity: "10",
    unit_cost: "20",
    valuation: "200",
    data: {}
  });

  await assert.rejects(
    () => revalueStockBalance(client, {
      tenantId: "t1", actorId: "a1", itemCode: "BAR0175-500", locationCode: "LOC-RETAIL",
      newUnitCost: -5, reason: "bad cost"
    }),
    /INVALID_REVALUATION_INPUT/
  );

  await assert.rejects(
    () => revalueStockBalance(client, {
      tenantId: "t1", actorId: "a1", itemCode: "BAR0175-500", locationCode: "LOC-RETAIL",
      newUnitCost: 100, reason: "ok"
    }),
    /REVALUATION_REASON_REQUIRED/
  );
});

test("InventoryWorkspaceView fixes opening stock txn fields and wires Correct modal", async () => {
  const src = await readFile(
    new URL("../../restaurantos/frontend/capabilities/inventory/ui/InventoryWorkspaceView.js", import.meta.url),
    "utf8"
  );

  assert.match(src, /quantity:\s*qty,\s*\r?\n\s*baseQuantity:\s*qty,/);
  assert.match(src, /uom:\s*baseUom,\s*\r?\n\s*baseUom,/);
  assert.match(src, /btn-correct-live-stock/);
  assert.match(src, /renderCorrectLiveStockModal\(/);
  assert.match(src, /\/api\/inventory\/correct-live-stock/);
  assert.doesNotMatch(src, /\/api\/inventory\/adjustments/);
  assert.doesNotMatch(src, /\/api\/inventory\/revalue/);
});
