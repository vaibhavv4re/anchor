/**
 * Anchor LAN — Server-Authoritative Inventory Consumption on Ticket READY (Model B)
 * Reuses barConsumptionMapping.js for POUR/UNIT items and local PostgreSQL recipes for RECIPE items.
 */
import { randomUUID } from "node:crypto";
import { resolveBarConsumption } from "../../../businessos/platform/bar/barConsumptionMapping.js";

export async function consumeInventoryForReadyTicket(client, { tenantId, ticket, actorId = "System" }) {
  const items = Array.isArray(ticket?.payload?.items) ? ticket.payload.items : [];
  if (!items.length) return { consumedLines: 0, exceptions: 0 };

  const codes = [...new Set(items.map(i => String(i.itemCode || "")).filter(Boolean))];
  const menuRes = await client.query(
    `SELECT id, item_code, item_name, category, variants, linked_inventory_sku, consumption_mode, recipe_id, routing
     FROM anchor_local_menu_items WHERE tenant_id=$1 AND item_code = ANY($2::text[])`,
    [tenantId, codes]
  );
  const menuByCode = new Map(menuRes.rows.map(m => [m.item_code, m]));

  // Load inventory master rows so resolveBarConsumption knows each SKU's authoritative base_uom (LTR vs CAN/PCS/BOTTLE)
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
    if (ticketInProgress && lineStatus !== "READY" && lineStatus !== "SERVED") continue;
    const lineKey = line.id || line.lineItemId || line.itemCode || "line";
    const operationId = `cons_${tenantId}_${ticket.order_id}_${lineKey}`;
    const existingOp = await client.query(
      "SELECT 1 FROM anchor_local_stock_operations WHERE tenant_id=$1 AND operation_id=$2",
      [tenantId, operationId]
    );
    if (existingOp.rowCount) continue;

    const menu = menuByCode.get(String(line.itemCode || ""));
    const isBar = ticket.station === "BAR" || String(menu?.routing || "").toUpperCase().includes("BAR");
    const catUpper = String(menu?.category || "").toUpperCase();
    const isCocktail = catUpper.includes("COCKTAIL") || catUpper.includes("MOCKTAIL");

    const deductions = [];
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
          quantity: barRes.totalDeduction,
          uom: barRes.baseUom || "LTR",
          locationCode: "LOC-BAR"
        });
      }
    } else if (menu) {
      const recRes = await client.query(
        `SELECT r.id, r.version FROM anchor_local_recipes r
         WHERE r.tenant_id=$1 AND r.status IN ('APPROVED', 'PUBLISHED')
           AND (r.id=$2 OR r.menu_item_id=$3) LIMIT 1`,
        [tenantId, menu.recipe_id || null, menu.id]
      );
      if (recRes.rowCount) {
        const ingRes = await client.query(
          "SELECT inventory_item_code, inventory_item_name, quantity, uom FROM anchor_local_recipe_ingredients WHERE tenant_id=$1 AND recipe_id=$2",
          [tenantId, recRes.rows[0].id]
        );
        const orderQty = Number(line.quantity) || 1;
        for (const ing of ingRes.rows) {
          const q = Number((Number(ing.quantity) * orderQty).toFixed(4));
          if (q > 0) {
            deductions.push({
              itemCode: ing.inventory_item_code,
              itemName: ing.inventory_item_name,
              quantity: q,
              uom: ing.uom || "KG",
              locationCode: isBar ? "LOC-BAR" : "LOC-KITCHEN"
            });
          }
        }
      }
    }

    if (!deductions.length) {
      exceptions++;
      await client.query(
        `INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details)
         VALUES ($1,$2,'RECIPE_MISSING_NON_BLOCKING','order_line',$3,$4::jsonb)`,
        [tenantId, actorId, String(line.id), JSON.stringify({ itemCode: line.itemCode, itemName: line.itemName, station: ticket.station })]
      );
      continue;
    }

    const opUuid = `op-${randomUUID()}`;
    await client.query(
      `INSERT INTO anchor_local_stock_operations
       (id, tenant_id, operation_id, operation_type, status, reference_type, reference_id, reference_line_id, occurred_at, performed_by)
       VALUES ($1,$2,$3,'SALE_CONSUMPTION','COMPLETED','ORDER_LINE',$4,$5,$6,$7)`,
      [opUuid, tenantId, operationId, String(ticket.order_id), String(line.id), now, actorId]
    );

    for (const d of deductions) {
      const txnId = `txn-${randomUUID()}`;
      await client.query(
        `INSERT INTO anchor_local_stock_transactions
         (id, tenant_id, operation_id, transaction_type, status, reference_type, reference_id, reference_line_id, item_code, item_name, location_code, quantity, uom, unit_cost, total_cost, performed_by, occurred_at)
         VALUES ($1,$2,$3,'SALE_CONSUMPTION','POSTED','ORDER_LINE',$4,$5,$6,$7,$8,$9,$10,0,0,$11,$12)
         ON CONFLICT DO NOTHING`,
        [txnId, tenantId, operationId, String(ticket.order_id), String(line.id), d.itemCode, d.itemName, d.locationCode, -Math.abs(d.quantity), d.uom, actorId, now]
      );
      await client.query(
        `INSERT INTO anchor_local_stock_balances (id, tenant_id, location_code, item_code, quantity, unit_cost, valuation, updated_at)
         VALUES ($1,$2,$3,$4,$5,0,0,NOW())
         ON CONFLICT (tenant_id, location_code, item_code)
         DO UPDATE SET quantity = anchor_local_stock_balances.quantity + EXCLUDED.quantity, updated_at = NOW()`,
        [`sb-${d.itemCode}-${d.locationCode}`, tenantId, d.locationCode, d.itemCode, -Math.abs(d.quantity)]
      );
      consumedLines++;
    }
  }
  return { consumedLines, exceptions };
}
