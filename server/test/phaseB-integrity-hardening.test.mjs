import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createDatabase } from "../src/database.mjs";
import { postStockOperation, backfillLegacyStockOperationFingerprints } from "../src/services/inventoryService.mjs";

test("Phase B (PostgreSQL 16): Migration 018 and fingerprint backfill preserve legacy txns, allow identical replay, and reject mismatch/quarantined", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const db = createDatabase(dbUrl);
  let pgAvailable = false;
  try {
    pgAvailable = await db.ping();
  } catch {
    pgAvailable = false;
  }
  if (!pgAvailable) {
    await db.close();
    t.skip("Local PostgreSQL not reachable");
    return;
  }

  await db.migrate();
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `tenant_pb_${suffix}`;
  const m018Sql = readFileSync(new URL("../src/migrations/018_backfill_legacy_stock_operations.sql", import.meta.url), "utf8");

  t.after(async () => {
    try {
      await db.query("DELETE FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_transactions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_operations WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_stock_balances WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_inventory WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tenants WHERE id=$1", [tenantId]);
    } finally {
      await db.close();
    }
  });

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Phase B Test', 'Phase B Test LLP')", [tenantId]);

  // 1. Simulate pre-Release-3 legacy transactions with NO operation header
  const op1 = `legacy_op1_${suffix}`;
  await db.query(
    `INSERT INTO anchor_local_stock_transactions
     (id, tenant_id, operation_id, transaction_type, status, item_code, item_name, location_code, quantity, uom, reference_type, reference_id, unit_cost, total_cost, performed_by, occurred_at)
     VALUES
     ($1, $2, $3, 'SALE_CONSUMPTION', 'POSTED', 'RM-01', 'Paneer', 'LOC-KITCHEN', -0.2500, 'KG', 'ORDER_LINE', 'ord_leg_1', 380, 95, 'System', NOW()),
     ($4, $2, $3, 'SALE_CONSUMPTION', 'POSTED', 'RM-02', 'Butter', 'LOC-KITCHEN', -0.1000, 'KG', 'ORDER_LINE', 'ord_leg_1', 500, 50, 'System', NOW())`,
    [randomUUID(), tenantId, op1, randomUUID()]
  );

  // 2. Simulate an already-backfilled header with NO payloadFingerprint and NO transactions (quarantine case)
  const opEmpty = `legacy_empty_${suffix}`;
  await db.query(
    `INSERT INTO anchor_local_stock_operations
     (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, occurred_at, performed_by, metadata)
     VALUES ($1, $2, $3, 'SALE_CONSUMPTION', 'POSTED', 'ORDER_LINE', 'ord_empty', NOW(), 'System', '{"backfilledFromLegacyTransactions":true}'::jsonb)`,
    [`op-leg-empty-${suffix}`, tenantId, opEmpty]
  );

  // 3. Simulate a runtime un-backfilled legacy header WITH transactions (to verify postStockOperation runtime reconstruction)
  const opRuntime = `legacy_rt_${suffix}`;
  await db.query(
    `INSERT INTO anchor_local_stock_operations
     (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, occurred_at, performed_by, metadata)
     VALUES ($1, $2, $3, 'SALE_CONSUMPTION', 'POSTED', 'ORDER_LINE', 'ord_rt', NOW(), 'System', '{"backfilledFromLegacyTransactions":true}'::jsonb)`,
    [`op-leg-rt-${suffix}`, tenantId, opRuntime]
  );
  await db.query(
    `INSERT INTO anchor_local_stock_transactions
     (id, tenant_id, operation_id, transaction_type, status, item_code, item_name, location_code, quantity, uom, reference_type, reference_id, unit_cost, total_cost, performed_by, occurred_at)
     VALUES ($1, $2, $3, 'SALE_CONSUMPTION', 'POSTED', 'RM-03', 'Cream', 'LOC-KITCHEN', -0.0500, 'LTR', 'ORDER_LINE', 'ord_rt', 200, 10, 'System', NOW())`,
    [randomUUID(), tenantId, opRuntime]
  );

  // Verify runtime reconstruction BEFORE running migration/backfill on opRuntime:
  await db.transaction(async (client) => {
    await assert.rejects(
      () => postStockOperation(client, {
        tenantId,
        operationId: opRuntime,
        operationType: "SALE_CONSUMPTION",
        referenceType: "ORDER_LINE",
        referenceId: "ord_rt",
        movements: [{ itemCode: "RM-03", locationCode: "LOC-KITCHEN", quantity: -0.5 }]
      }),
      (err) => err.status === 409 && err.code === "IDEMPOTENCY_KEY_REUSED"
    );

    const sameRt = await postStockOperation(client, {
      tenantId,
      operationId: opRuntime,
      operationType: "SALE_CONSUMPTION",
      referenceType: "ORDER_LINE",
      referenceId: "ord_rt",
      movements: [{ itemCode: "RM-03", locationCode: "LOC-KITCHEN", quantity: -0.05 }]
    });
    assert.equal(sameRt.duplicate, true);
    assert.equal(sameRt.transactionCount, 1);
  });

  // Now run Migration 018 SQL + fingerprint backfill
  await db.transaction(async (client) => {
    await client.query(m018Sql);
    await backfillLegacyStockOperationFingerprints(client);
  });

  // Verify op1 header was created with canonical fingerprint and all 2 transactions preserved
  const op1Row = await db.query(
    "SELECT status, metadata FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_id=$2",
    [tenantId, op1]
  );
  assert.equal(op1Row.rowCount, 1);
  assert.equal(op1Row.rows[0].status, "POSTED");
  assert.ok(op1Row.rows[0].metadata.payloadFingerprint);

  const opEmptyRow = await db.query(
    "SELECT metadata FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_id=$2",
    [tenantId, opEmpty]
  );
  assert.equal(opEmptyRow.rows[0].metadata.quarantinedMissingTransactions, true);

  // Verify replay behaviour for op1 & opEmpty
  await db.transaction(async (client) => {
    const replaySame = await postStockOperation(client, {
      tenantId,
      operationId: op1,
      operationType: "SALE_CONSUMPTION",
      referenceType: "ORDER_LINE",
      referenceId: "ord_leg_1",
      movements: [
        { itemCode: "RM-01", locationCode: "LOC-KITCHEN", quantity: -0.25 },
        { itemCode: "RM-02", locationCode: "LOC-KITCHEN", quantity: -0.1 }
      ]
    });
    assert.equal(replaySame.duplicate, true);
    assert.equal(replaySame.transactionCount, 2);

    await assert.rejects(
      () => postStockOperation(client, {
        tenantId,
        operationId: op1,
        operationType: "SALE_CONSUMPTION",
        referenceType: "ORDER_LINE",
        referenceId: "ord_leg_1",
        movements: [
          { itemCode: "RM-01", locationCode: "LOC-KITCHEN", quantity: -0.5 },
          { itemCode: "RM-02", locationCode: "LOC-KITCHEN", quantity: -0.1 }
        ]
      }),
      (err) => err.status === 409 && err.code === "IDEMPOTENCY_KEY_REUSED"
    );

    await assert.rejects(
      () => postStockOperation(client, {
        tenantId,
        operationId: opEmpty,
        operationType: "SALE_CONSUMPTION",
        referenceType: "ORDER_LINE",
        referenceId: "ord_empty",
        movements: [{ itemCode: "RM-01", locationCode: "LOC-KITCHEN", quantity: -0.25 }]
      }),
      (err) => err.status === 409 && err.code === "IDEMPOTENCY_KEY_REUSED"
    );
  });
});
