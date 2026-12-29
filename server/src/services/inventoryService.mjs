/**
 * Anchor LAN — Authoritative Inventory Movement Service (Release 3)
 * Single transactional path for sale consumption, reversals, wastage,
 * approved adjustments, exception lifecycle, negative-stock enforcement,
 * and ledger reconciliation.
 */
import { randomUUID, createHash } from "node:crypto";
import { resolveBarConsumption } from "../../../businessos/platform/bar/barConsumptionMapping.js";

function httpError(status, code) {
  const err = new Error(code);
  err.status = status;
  err.code = code;
  return err;
}

export function buildStockOperationFingerprint({ operationType, movements = [] }) {
  const canonical = {
    operationType: String(operationType || "").toUpperCase(),
    movements: (Array.isArray(movements) ? movements : [])
      .map((m) => ({
        itemCode: String(m.itemCode || "").toUpperCase(),
        locationCode: String(m.locationCode || "").toUpperCase(),
        quantity: Number(Number(m.quantity || 0).toFixed(4))
      }))
      .sort((a, b) => a.itemCode.localeCompare(b.itemCode) || a.locationCode.localeCompare(b.locationCode))
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function backfillLegacyStockOperationFingerprints(client) {
  const missing = await client.query(
    `SELECT tenant_id, operation_id, operation_type
     FROM anchor_local_stock_operations
     WHERE status <> 'EXCEPTION'
       AND (metadata IS NULL OR metadata->>'payloadFingerprint' IS NULL)
       AND COALESCE((metadata->>'quarantinedMissingTransactions')::boolean, false) = false`
  );
  let backfilled = 0;
  let quarantined = 0;
  for (const op of missing.rows || []) {
    const txns = await client.query(
      "SELECT item_code, location_code, quantity FROM anchor_local_stock_transactions WHERE tenant_id=$1 AND operation_id=$2",
      [op.tenant_id, op.operation_id]
    );
    if (txns.rows?.length) {
      const fp = buildStockOperationFingerprint({
        operationType: op.operation_type,
        movements: txns.rows.map((r) => ({
          itemCode: r.item_code,
          locationCode: r.location_code,
          quantity: r.quantity
        }))
      });
      await client.query(
        `UPDATE anchor_local_stock_operations
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('payloadFingerprint', $3::text)
         WHERE tenant_id=$1 AND operation_id=$2`,
        [op.tenant_id, op.operation_id, fp]
      );
      backfilled += 1;
    } else {
      await client.query(
        `UPDATE anchor_local_stock_operations
         SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"quarantinedMissingTransactions":true}'::jsonb
         WHERE tenant_id=$1 AND operation_id=$2`,
        [op.tenant_id, op.operation_id]
      );
      quarantined += 1;
    }
  }
  return { backfilled, quarantined };
}

/**
 * Authoritative stock operation & ledger poster.
 * Guarantees:
 * - Atomic idempotency via INSERT ... ON CONFLICT (tenant_id, operation_id) DO NOTHING RETURNING id
 * - Payload fingerprint verification (409 IDEMPOTENCY_KEY_REUSED on mismatch)
 * - Exact transaction row count verification (never silently skips conflicts)
 * - Concurrency-safe negative-stock BLOCK enforcement and auditable ALLOW_WITH_ALERT warnings
 */
export async function postStockOperation(client, {
  tenantId,
  operationId,
  operationType,
  referenceType,
  referenceId,
  referenceLineId = null,
  recipeId = null,
  recipeVersion = "v1.0",
  reversalOfOperationId = null,
  reversalReason = null,
  actorId = "System",
  occurredAt = new Date().toISOString(),
  movements = [],
  exceptionReason = null,
  metadata = {}
}) {
  const isException = !movements.length;
  const opStatus = isException ? "EXCEPTION" : "POSTED";
  const opUuid = `op-${randomUUID()}`;
  const payloadFingerprint = buildStockOperationFingerprint({ operationType, movements });
  const enrichedMetadata = { ...(metadata || {}), payloadFingerprint };

  const opIns = await client.query(
    `INSERT INTO anchor_local_stock_operations
     (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, reference_line_id,
      recipe_id, recipe_version, exception_reason, reversal_of_operation_id, occurred_at, performed_by, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
     ON CONFLICT (tenant_id, operation_id) DO NOTHING
     RETURNING id`,
    [
      opUuid, tenantId, operationId, operationType, opStatus, referenceType,
      String(referenceId), referenceLineId ? String(referenceLineId) : null,
      recipeId, recipeVersion, exceptionReason, reversalOfOperationId,
      occurredAt, actorId, JSON.stringify(enrichedMetadata)
    ]
  );

  if (opIns.rowCount === 0) {
    const existingRes = await client.query(
      "SELECT operation_type, status, metadata FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_id=$2",
      [tenantId, operationId]
    );
    const existing = existingRes.rows?.[0] || null;
    const existingFp = existing?.metadata?.payloadFingerprint || null;
    if (existingFp) {
      if (existingFp !== payloadFingerprint) {
        throw httpError(409, "IDEMPOTENCY_KEY_REUSED");
      }
    } else if (existing?.status !== "EXCEPTION") {
      // Legacy backfilled header without stored fingerprint: reconstruct from immutable ledger rows or quarantine.
      const legacyRows = await client.query(
        "SELECT item_code, location_code, quantity FROM anchor_local_stock_transactions WHERE tenant_id=$1 AND operation_id=$2",
        [tenantId, operationId]
      );
      if (!legacyRows.rows?.length) {
        throw httpError(409, "IDEMPOTENCY_KEY_REUSED");
      }
      const reconstructedFp = buildStockOperationFingerprint({
        operationType: existing?.operation_type || operationType,
        movements: legacyRows.rows.map((r) => ({
          itemCode: r.item_code,
          locationCode: r.location_code,
          quantity: r.quantity
        }))
      });
      if (reconstructedFp !== payloadFingerprint) {
        throw httpError(409, "IDEMPOTENCY_KEY_REUSED");
      }
      await client.query(
        `UPDATE anchor_local_stock_operations
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('payloadFingerprint', $3::text)
         WHERE tenant_id=$1 AND operation_id=$2`,
        [tenantId, operationId, reconstructedFp]
      );
    }
    const txnCountRes = await client.query(
      "SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_transactions WHERE tenant_id=$1 AND operation_id=$2",
      [tenantId, operationId]
    );
    return {
      duplicate: true,
      operationId,
      status: existing?.status || opStatus,
      transactionCount: Number(txnCountRes.rows?.[0]?.cnt || 0)
    };
  }

  if (isException) {
    await client.query(
      `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
       VALUES ($1,$2,'INVENTORY_EXCEPTION','stock_operation',$3,$4::jsonb)`,
      [tenantId, actorId, operationId, JSON.stringify({ referenceType, referenceId, referenceLineId, reason: exceptionReason, ...metadata })]
    );
    return { duplicate: false, operationId, status: "EXCEPTION", transactionCount: 0 };
  }

  // Guard against pre-Release-3 legacy ledger rows that exist without an operation header.
  const legacyTxnRes = await client.query(
    "SELECT COUNT(*)::int AS cnt FROM anchor_local_stock_transactions WHERE tenant_id=$1 AND operation_id=$2",
    [tenantId, operationId]
  );
  const legacyCnt = Number(legacyTxnRes.rows?.[0]?.cnt || 0);
  if (legacyCnt > 0) {
    return {
      duplicate: true,
      operationId,
      status: opStatus,
      transactionCount: legacyCnt
    };
  }

  // Load negative-stock policy for items being deducted
  const deductedCodes = [...new Set(movements.filter(m => Number(m.quantity) < 0).map(m => String(m.itemCode)))];
  const policyByCode = new Map();
  if (deductedCodes.length > 0) {
    const polRes = await client.query(
      "SELECT item_code, negative_stock_policy FROM anchor_local_inventory WHERE tenant_id=$1 AND item_code = ANY($2::text[])",
      [tenantId, deductedCodes]
    );
    for (const row of polRes.rows) {
      policyByCode.set(row.item_code, String(row.negative_stock_policy || "ALLOW_WITH_ALERT").toUpperCase());
    }
  }

  let insertedTxns = 0;
  for (const m of movements) {
    const qty = Number(m.quantity);
    if (!Number.isFinite(qty) || qty === 0) {
      throw httpError(400, "INVALID_STOCK_MOVEMENT_QUANTITY");
    }
    const txnId = `txn-${randomUUID()}`;
    const txnRes = await client.query(
      `INSERT INTO anchor_local_stock_transactions
       (id, tenant_id, operation_id, transaction_type, status, reference_id, item_code, item_name, location_code, quantity, uom,
        reference_type, reference_line_id, recipe_id, recipe_version, reversal_of_operation_id, reversal_reason,
        unit_cost, total_cost, performed_by, notes, occurred_at)
       VALUES ($1,$2,$3,$4,'POSTED',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,0,0,$17,$18,$19)
       RETURNING id`,
      [
        txnId, tenantId, operationId, operationType, String(referenceId),
        m.itemCode, m.itemName || m.itemCode, m.locationCode, qty, m.uom || "UNIT",
        referenceType, referenceLineId ? String(referenceLineId) : null,
        recipeId, recipeVersion, reversalOfOperationId, reversalReason,
        actorId, m.notes || null, occurredAt
      ]
    );
    if (txnRes.rowCount !== 1) {
      throw httpError(500, "STOCK_TRANSACTION_INSERT_FAILED");
    }
    insertedTxns++;

    const policy = policyByCode.get(String(m.itemCode)) || "ALLOW_WITH_ALERT";
    if (qty < 0 && policy === "BLOCK") {
      const balUpd = await client.query(
        `UPDATE anchor_local_stock_balances
         SET quantity = quantity + $1, updated_at = NOW()
         WHERE tenant_id=$2 AND location_code=$3 AND item_code=$4 AND quantity + $1 >= 0
         RETURNING quantity`,
        [qty, tenantId, m.locationCode, m.itemCode]
      );
      if (balUpd.rowCount === 0) {
        throw httpError(409, `INSUFFICIENT_STOCK_${m.itemCode}_${m.locationCode}`);
      }
    } else {
      const balRes = await client.query(
        `INSERT INTO anchor_local_stock_balances (id, tenant_id, location_code, item_code, quantity, unit_cost, valuation, updated_at)
         VALUES ($1,$2,$3,$4,$5,0,0,NOW())
         ON CONFLICT (tenant_id, location_code, item_code)
         DO UPDATE SET quantity = anchor_local_stock_balances.quantity + EXCLUDED.quantity, updated_at = NOW()
         RETURNING quantity`,
        [`sb-${m.itemCode}-${m.locationCode}`, tenantId, m.locationCode, m.itemCode, qty]
      );
      const resultingQty = balRes.rows?.[0]?.quantity !== undefined ? Number(balRes.rows[0].quantity) : null;
      if (qty < 0 && resultingQty !== null && resultingQty < 0) {
        await client.query(
          `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
           VALUES ($1,$2,'NEGATIVE_STOCK_ALERT','stock_balance',$3,$4::jsonb)`,
          [
            tenantId,
            actorId,
            `${m.itemCode}@${m.locationCode}`,
            JSON.stringify({
              operationId,
              itemCode: m.itemCode,
              locationCode: m.locationCode,
              delta: qty,
              resultingQuantity: resultingQty,
              occurredAt
            })
          ]
        );
      }
    }
  }

  if (insertedTxns !== movements.length) {
    throw httpError(500, "STOCK_TRANSACTION_COUNT_MISMATCH");
  }

  return { duplicate: false, operationId, status: "POSTED", transactionCount: insertedTxns };
}

export async function consumeInventoryForReadyTicket(client, { tenantId, ticket, actorId = "System" }) {
  const items = Array.isArray(ticket?.payload?.items) ? ticket.payload.items : [];
  if (!items.length) return { consumedLines: 0, exceptions: 0 };

  const codes = [...new Set(items.map(i => String(i.itemCode || "")).filter(Boolean))];
  const menuRes = codes.length
    ? await client.query(
        `SELECT id, item_code, item_name, category, variants, linked_inventory_sku, consumption_mode, recipe_id, routing
         FROM anchor_local_menu_items WHERE tenant_id=$1 AND item_code = ANY($2::text[])`,
        [tenantId, codes]
      )
    : { rows: [] };
  const menuByCode = new Map(menuRes.rows.map(m => [m.item_code, m]));

  const candidateSkus = new Set();
  for (const m of menuRes.rows) {
    if (m.linked_inventory_sku) candidateSkus.add(String(m.linked_inventory_sku).toUpperCase());
    if (Array.isArray(m.variants)) {
      for (const v of m.variants) {
        if (v?.linkedInventorySku) candidateSkus.add(String(v.linkedInventorySku).toUpperCase());
      }
    }
  }
  const invMasterRows = candidateSkus.size
    ? (await client.query(
        `SELECT item_code, item_name, base_uom, data FROM anchor_local_inventory WHERE tenant_id=$1 AND item_code = ANY($2::text[])`,
        [tenantId, [...candidateSkus]]
      )).rows
    : [];

  let consumedLines = 0;
  let exceptions = 0;
  const now = new Date().toISOString();

  const ticketInProgress = ["QUEUED", "PREPARING"].includes(String(ticket?.status || "").toUpperCase());
  for (const line of items) {
    const lineStatus = String(line.itemStatus || line.status || "").toUpperCase();
    if (lineStatus === "CANCELLED" || line.cancelled) continue;
    if (ticketInProgress && lineStatus !== "READY" && lineStatus !== "SERVED") continue;

    const lineKey = line.id || line.lineItemId || line.itemCode || "line";
    const operationId = `cons_${tenantId}_${ticket.order_id}_${lineKey}`;

    const priorOp = await client.query(
      "SELECT status FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_id=$2",
      [tenantId, operationId]
    );
    if (priorOp.rowCount > 0) {
      continue;
    }

    const menu = menuByCode.get(String(line.itemCode || ""));
    const isBar = ticket.station === "BAR" || String(menu?.routing || "").toUpperCase().includes("BAR");
    const catUpper = String(menu?.category || "").toUpperCase();
    const isCocktail = catUpper.includes("COCKTAIL") || catUpper.includes("MOCKTAIL");

    const deductions = [];
    let recipeId = null;
    let recipeVersion = "v1.0";
    let exceptionReason = null;

    if (isBar && !isCocktail && menu) {
      const variants = Array.isArray(menu.variants) ? menu.variants : [];
      const lineNameLower = String(line.name || line.itemName || "").toLowerCase();
      const variantObj = variants.find(v =>
        (line.variantId && v.id === line.variantId) ||
        (line.variantName && v.name === line.variantName)
      ) || variants.find(v => v.name && lineNameLower.includes(`(${String(v.name).toLowerCase()})`))
        || variants.find(v => v.name && lineNameLower.includes(String(v.name).toLowerCase()))
        || null;
      const barRes = resolveBarConsumption(
        {
          itemCode: menu.item_code,
          itemName: menu.item_name,
          category: menu.category,
          linkedInventorySku: menu.linked_inventory_sku,
          consumptionMode: menu.consumption_mode
        },
        variantObj,
        { orderQty: Number(line.quantity) || 1, inventoryMaster: invMasterRows }
      );
      if (barRes?.success && barRes.totalDeduction > 0 && barRes.inventoryItemCode) {
        deductions.push({
          itemCode: barRes.inventoryItemCode,
          itemName: barRes.inventoryItemName || barRes.inventoryItemCode,
          quantity: -Math.abs(barRes.totalDeduction),
          uom: barRes.baseUom || "LTR",
          locationCode: "LOC-BAR"
        });
      } else {
        exceptionReason = barRes?.reason || "BAR_SKU_MAPPING_MISSING";
      }
    } else if (menu) {
      const recRes = await client.query(
        `SELECT r.id, r.version FROM anchor_local_recipes r
         WHERE r.tenant_id=$1 AND r.status IN ('APPROVED', 'PUBLISHED')
           AND (r.id=$2 OR r.menu_item_id=$3) LIMIT 1`,
        [tenantId, menu.recipe_id || null, menu.id]
      );
      if (recRes.rowCount) {
        recipeId = recRes.rows[0].id;
        recipeVersion = recRes.rows[0].version || "v1.0";
        const ingRes = await client.query(
          "SELECT inventory_item_code, inventory_item_name, quantity, uom FROM anchor_local_recipe_ingredients WHERE tenant_id=$1 AND recipe_id=$2",
          [tenantId, recipeId]
        );
        const orderQty = Number(line.quantity) || 1;
        for (const ing of ingRes.rows) {
          const q = Number((Number(ing.quantity) * orderQty).toFixed(4));
          if (q > 0) {
            deductions.push({
              itemCode: ing.inventory_item_code,
              itemName: ing.inventory_item_name,
              quantity: -Math.abs(q),
              uom: ing.uom || "KG",
              locationCode: isBar ? "LOC-BAR" : "LOC-KITCHEN"
            });
          }
        }
        if (!deductions.length) exceptionReason = "RECIPE_HAS_NO_INGREDIENTS";
      } else {
        exceptionReason = isCocktail ? "COCKTAIL_RECIPE_MISSING" : "RECIPE_MISSING";
      }
    } else {
      exceptionReason = "MENU_ITEM_NOT_FOUND";
    }

    const res = await postStockOperation(client, {
      tenantId,
      operationId,
      operationType: "SALE_CONSUMPTION",
      referenceType: "ORDER_LINE",
      referenceId: String(ticket.order_id),
      referenceLineId: String(line.id || lineKey),
      recipeId,
      recipeVersion,
      actorId,
      occurredAt: now,
      movements: deductions,
      exceptionReason: deductions.length ? null : (exceptionReason || "RECIPE_OR_MAPPING_MISSING"),
      metadata: {
        itemCode: line.itemCode,
        itemName: line.itemName || line.name || line.itemCode,
        station: ticket.station,
        quantity: Number(line.quantity) || 1
      }
    });

    if (res.duplicate) continue;
    if (res.status === "EXCEPTION") {
      exceptions++;
    } else {
      consumedLines += res.transactionCount;
    }
  }
  return { consumedLines, exceptions };
}

export async function reverseStockConsumptionForOperation(client, {
  tenantId,
  operationId,
  actorId,
  reason = "ORDER_CANCELLED"
}) {
  const opRes = await client.query(
    `SELECT id, operation_id, operation_type, status, reference_type, reference_id, reference_line_id, recipe_id, recipe_version
     FROM anchor_local_stock_operations
     WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE`,
    [tenantId, operationId]
  );
  if (!opRes.rowCount) throw httpError(404, "STOCK_OPERATION_NOT_FOUND");
  const op = opRes.rows[0];
  if (op.status === "REVERSED") {
    return { alreadyReversed: true, operationId, reversalOperationId: null };
  }

  let reversalOperationId = null;
  if (op.status === "POSTED" || op.status === "COMPLETED") {
    const txnRes = await client.query(
      `SELECT item_code, item_name, location_code, quantity, uom
       FROM anchor_local_stock_transactions
       WHERE tenant_id=$1 AND operation_id=$2`,
      [tenantId, operationId]
    );
    const movements = txnRes.rows.map((t) => ({
      itemCode: t.item_code,
      itemName: t.item_name,
      locationCode: t.location_code,
      quantity: -Number(t.quantity),
      uom: t.uom,
      notes: `Reversal of ${operationId}: ${reason}`
    }));

    if (movements.length > 0) {
      reversalOperationId = `rev_${operationId}`;
      await postStockOperation(client, {
        tenantId,
        operationId: reversalOperationId,
        operationType: "CONSUMPTION_REVERSAL",
        referenceType: op.reference_type,
        referenceId: op.reference_id,
        referenceLineId: op.reference_line_id,
        recipeId: op.recipe_id,
        recipeVersion: op.recipe_version,
        reversalOfOperationId: operationId,
        reversalReason: reason,
        actorId,
        movements,
        metadata: { reversedOperationId: operationId, reason }
      });
    }
  }

  await client.query(
    `UPDATE anchor_local_stock_operations
     SET status='REVERSED', resolved_by=$1, resolved_at=NOW(), resolution_notes=$2
     WHERE tenant_id=$3 AND operation_id=$4`,
    [actorId, reason, tenantId, operationId]
  );
  await client.query(
    `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
     VALUES ($1,$2,'STOCK_CONSUMPTION_REVERSED','stock_operation',$3,$4::jsonb)`,
    [tenantId, actorId, operationId, JSON.stringify({ reversalOperationId, reason, previousStatus: op.status })]
  );
  return { alreadyReversed: false, operationId, reversalOperationId };
}

export async function reverseInventoryForCancelledOrderOrTicket(client, {
  tenantId,
  orderId,
  lineIds = null,
  actorId,
  reason = "CANCELLED_AFTER_PREPARATION"
}) {
  const opsRes = await client.query(
    `SELECT operation_id, reference_line_id, status
     FROM anchor_local_stock_operations
     WHERE tenant_id=$1 AND reference_type='ORDER_LINE' AND reference_id=$2
       AND operation_type='SALE_CONSUMPTION'
     FOR UPDATE`,
    [tenantId, String(orderId)]
  );
  const filterSet = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(String)) : null;
  const results = [];
  for (const row of opsRes.rows) {
    if (filterSet && !filterSet.has(String(row.reference_line_id || ""))) continue;
    if (row.status === "REVERSED") continue;
    results.push(await reverseStockConsumptionForOperation(client, {
      tenantId,
      operationId: row.operation_id,
      actorId,
      reason
    }));
  }
  return results;
}

export async function waiveStockException(client, {
  tenantId,
  operationId,
  actorId,
  reason,
  notes = ""
}) {
  if (!reason || String(reason).trim().length < 3) {
    throw httpError(400, "WAIVER_REASON_REQUIRED");
  }
  const opRes = await client.query(
    "SELECT id, operation_id, status, exception_reason FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_id=$2 FOR UPDATE",
    [tenantId, operationId]
  );
  if (!opRes.rowCount) throw httpError(404, "STOCK_OPERATION_NOT_FOUND");
  const op = opRes.rows[0];
  if (op.status !== "EXCEPTION") {
    throw httpError(409, "OPERATION_NOT_IN_EXCEPTION_STATE");
  }
  const combinedNotes = notes ? `${reason}: ${notes}` : reason;
  await client.query(
    `UPDATE anchor_local_stock_operations
     SET status='WAIVED_WITH_APPROVAL', resolved_by=$1, resolved_at=NOW(), resolution_notes=$2
     WHERE tenant_id=$3 AND operation_id=$4`,
    [actorId, combinedNotes, tenantId, operationId]
  );
  await client.query(
    `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
     VALUES ($1,$2,'INVENTORY_EXCEPTION_WAIVED','stock_operation',$3,$4::jsonb)`,
    [tenantId, actorId, operationId, JSON.stringify({ originalReason: op.exception_reason, waiverReason: reason, notes })]
  );
  return { operationId, status: "WAIVED_WITH_APPROVAL", resolvedBy: actorId, resolutionNotes: combinedNotes };
}

export async function recordWastage(client, {
  tenantId,
  actorId,
  itemCode,
  itemName = null,
  locationCode,
  quantity,
  uom = "UNIT",
  reason,
  idempotencyKey
}) {
  const qty = Number(quantity);
  if (!itemCode || !locationCode || !Number.isFinite(qty) || qty <= 0) {
    throw httpError(400, "INVALID_WASTAGE_INPUT");
  }
  if (!reason || String(reason).trim().length < 3) {
    throw httpError(400, "WASTAGE_REASON_REQUIRED");
  }
  const opId = idempotencyKey ? `wast_${tenantId}_${idempotencyKey}` : `wast_${tenantId}_${randomUUID()}`;
  const res = await postStockOperation(client, {
    tenantId,
    operationId: opId,
    operationType: "WASTAGE",
    referenceType: "WASTAGE",
    referenceId: opId,
    actorId,
    movements: [{
      itemCode: String(itemCode).toUpperCase(),
      itemName: itemName || String(itemCode).toUpperCase(),
      locationCode: String(locationCode).toUpperCase(),
      quantity: -Math.abs(qty),
      uom,
      notes: reason
    }],
    metadata: { reason }
  });
  await client.query(
    `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
     VALUES ($1,$2,'STOCK_WASTAGE_POSTED','stock_operation',$3,$4::jsonb)`,
    [tenantId, actorId, opId, JSON.stringify({ itemCode, locationCode, quantity: qty, uom, reason })]
  );
  return res;
}

export async function recordApprovedAdjustment(client, {
  tenantId,
  actorId,
  itemCode,
  itemName = null,
  locationCode,
  quantityDelta,
  uom = "UNIT",
  reason,
  idempotencyKey
}) {
  const delta = Number(quantityDelta);
  if (!itemCode || !locationCode || !Number.isFinite(delta) || delta === 0) {
    throw httpError(400, "INVALID_ADJUSTMENT_INPUT");
  }
  if (!reason || String(reason).trim().length < 3) {
    throw httpError(400, "ADJUSTMENT_REASON_REQUIRED");
  }
  const opId = idempotencyKey ? `adj_${tenantId}_${idempotencyKey}` : `adj_${tenantId}_${randomUUID()}`;
  const res = await postStockOperation(client, {
    tenantId,
    operationId: opId,
    operationType: "APPROVED_ADJUSTMENT",
    referenceType: "ADJUSTMENT",
    referenceId: opId,
    actorId,
    movements: [{
      itemCode: String(itemCode).toUpperCase(),
      itemName: itemName || String(itemCode).toUpperCase(),
      locationCode: String(locationCode).toUpperCase(),
      quantity: delta,
      uom,
      notes: reason
    }],
    metadata: { reason }
  });
  await client.query(
    `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
     VALUES ($1,$2,'STOCK_ADJUSTMENT_POSTED','stock_operation',$3,$4::jsonb)`,
    [tenantId, actorId, opId, JSON.stringify({ itemCode, locationCode, quantityDelta: delta, uom, reason })]
  );
  return res;
}

export async function revalueStockBalance(client, {
  tenantId,
  actorId,
  itemCode,
  locationCode,
  newUnitCost,
  reason,
  idempotencyKey = null
}) {
  const code = String(itemCode || "").toUpperCase().trim();
  const loc = String(locationCode || "").toUpperCase().trim();
  const cost = Number(newUnitCost);
  const trimmedReason = String(reason || "").trim();

  if (!code || !loc || !Number.isFinite(cost) || cost < 0) {
    throw httpError(400, "INVALID_REVALUATION_INPUT");
  }
  if (trimmedReason.length < 3) {
    throw httpError(400, "REVALUATION_REASON_REQUIRED");
  }

  const opId = idempotencyKey ? `reval_${tenantId}_${idempotencyKey}` : `reval_${tenantId}_${randomUUID()}`;

  const balRes = await client.query(
    `SELECT id, quantity, unit_cost, valuation, data
     FROM anchor_local_stock_balances
     WHERE tenant_id=$1 AND location_code=$2 AND item_code=$3
     FOR UPDATE`,
    [tenantId, loc, code]
  );
  if (balRes.rowCount === 0) {
    throw httpError(404, `STOCK_BALANCE_NOT_FOUND_${code}_${loc}`);
  }

  const row = balRes.rows[0];
  const qty = Number(row.quantity || 0);
  const prevUnitCost = Number(row.unit_cost || 0);
  const prevValuation = Number(row.valuation || 0);
  const roundedCost = Math.round(cost * 100) / 100;
  const newValuation = Math.round(qty * roundedCost * 100) / 100;

  const existingData = row.data && typeof row.data === "object" ? { ...row.data } : {};
  const updatedData = {
    ...existingData,
    unitCost: roundedCost,
    valuation: newValuation,
    updatedAt: new Date().toISOString()
  };

  await client.query(
    `UPDATE anchor_local_stock_balances
     SET unit_cost=$1, valuation=$2, data=$3::jsonb, updated_at=NOW()
     WHERE tenant_id=$4 AND id=$5`,
    [roundedCost, newValuation, JSON.stringify(updatedData), tenantId, row.id]
  );

  await client.query(
    `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
     VALUES ($1,$2,'STOCK_REVALUATION_POSTED','stock_balance',$3,$4::jsonb)`,
    [
      tenantId,
      actorId,
      `${code}@${loc}`,
      JSON.stringify({
        operationId: opId,
        itemCode: code,
        locationCode: loc,
        quantity: qty,
        previousUnitCost: prevUnitCost,
        newUnitCost: roundedCost,
        previousValuation: prevValuation,
        newValuation,
        reason: trimmedReason
      })
    ]
  );

  return {
    operationId: opId,
    itemCode: code,
    locationCode: loc,
    quantity: qty,
    previousUnitCost: prevUnitCost,
    unitCost: roundedCost,
    previousValuation: prevValuation,
    valuation: newValuation
  };
}

export async function reconcileInventoryLedger(client, { tenantId }) {
  const mismatchRes = await client.query(
    `WITH ledger AS (
       SELECT location_code, item_code, COALESCE(SUM(quantity), 0)::numeric(12,4) AS ledger_qty
       FROM anchor_local_stock_transactions
       WHERE tenant_id=$1 AND status='POSTED'
       GROUP BY location_code, item_code
     ),
     bal AS (
       SELECT location_code, item_code, quantity::numeric(12,4) AS balance_qty
       FROM anchor_local_stock_balances
       WHERE tenant_id=$1
     )
     SELECT COALESCE(l.location_code, b.location_code) AS location_code,
            COALESCE(l.item_code, b.item_code) AS item_code,
            COALESCE(l.ledger_qty, 0) AS ledger_qty,
            COALESCE(b.balance_qty, 0) AS balance_qty,
            (COALESCE(b.balance_qty, 0) - COALESCE(l.ledger_qty, 0))::numeric(12,4) AS discrepancy
     FROM ledger l
     FULL OUTER JOIN bal b ON l.location_code=b.location_code AND l.item_code=b.item_code
     WHERE ABS(COALESCE(b.balance_qty, 0) - COALESCE(l.ledger_qty, 0)) > 0.0001
     ORDER BY item_code, location_code`,
    [tenantId]
  );
  const statusRes = await client.query(
    `SELECT status, COUNT(*)::int AS count
     FROM anchor_local_stock_operations
     WHERE tenant_id=$1
     GROUP BY status`,
    [tenantId]
  );
  const excRes = await client.query(
    `SELECT operation_id, reference_id, reference_line_id, exception_reason, occurred_at, metadata
     FROM anchor_local_stock_operations
     WHERE tenant_id=$1 AND status='EXCEPTION'
     ORDER BY occurred_at DESC LIMIT 200`,
    [tenantId]
  );

  return {
    ledgerVsBalanceMismatches: mismatchRes.rows,
    operationStatusCounts: Object.fromEntries(statusRes.rows.map(r => [r.status, r.count])),
    unresolvedExceptions: excRes.rows,
    reconciled: mismatchRes.rowCount === 0 && excRes.rowCount === 0
  };
}
