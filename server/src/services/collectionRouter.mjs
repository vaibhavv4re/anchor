import { randomUUID } from "node:crypto";

const OPERATIONAL_COLLECTIONS = new Set([
  "inventory_requests", "stock_issues", "stock_transfers", "stock_adjustments", "stock_counts",
  "stock_requisitions", "table_runtime_states",
  "supplier_catalog", "production_batches", "retail_products", "retail_categories", "retail_sales",
  "expenses", "supplier_invoices", "supplier_payments"
]);

export const SUPPORTED_COLLECTIONS = new Set([
  // Slice A
  "cancellation_requests", "prepared_item_holds", "disposition_policies",
  "invoice_corrections", "commercial_waivers", "shift_registers", "attendance",
  // Slice B
  "inventory_categories", "inventory_uoms", "storage_locations", "suppliers",
  "purchase_orders", "goods_receipt_notes", "stock_transactions",
  "inventory", "recipes", "recipe_ingredients", "stock_balances",
  // Slice C
  "devices", "system_config", "tax_configurations", "offers",
  "kitchen_menu_items", "dining_areas", "tables_master",
  ...OPERATIONAL_COLLECTIONS
]);

export async function listCollection(db, tenantId, name, options = {}) {
  if (!SUPPORTED_COLLECTIONS.has(name)) return null;
  const limit = Math.min(501, Math.max(1, Number.parseInt(options.limit, 10) || 200));
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
  if (OPERATIONAL_COLLECTIONS.has(name)) {
    const r = await db.query(
      "SELECT data FROM anchor_local_operational_records WHERE tenant_id=$1 AND collection=$2 ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
      [tenantId, name, limit, offset]
    );
    return r.rows.map(x => x.data);
  }
  const tableMap = {
    cancellation_requests: "anchor_local_cancellation_requests",
    prepared_item_holds: "anchor_local_prepared_item_holds",
    disposition_policies: "anchor_local_disposition_policies",
    invoice_corrections: "anchor_local_invoice_corrections",
    commercial_waivers: "anchor_local_commercial_waivers",
    shift_registers: "anchor_local_shift_registers",
    attendance: "anchor_local_attendance",
    inventory_categories: "anchor_local_inventory_categories",
    inventory_uoms: "anchor_local_inventory_uoms",
    storage_locations: "anchor_local_storage_locations",
    suppliers: "anchor_local_suppliers",
    inventory: "anchor_local_inventory",
    recipes: "anchor_local_recipes",
    recipe_ingredients: "anchor_local_recipe_ingredients",
    stock_balances: "anchor_local_stock_balances",
    purchase_orders: "anchor_local_purchase_orders",
    goods_receipt_notes: "anchor_local_goods_receipt_notes",
    stock_transactions: "anchor_local_stock_transactions",
    devices: "anchor_local_devices",
    system_config: "anchor_local_system_config",
    tax_configurations: "anchor_local_tax_configurations",
    offers: "anchor_local_offers"
  };
  const tbl = tableMap[name];
  if (!tbl) return [];
  const orderCol = name === "shift_registers"
    ? "opened_at DESC"
    : (["inventory_categories", "inventory_uoms", "storage_locations", "suppliers", "inventory", "recipes", "recipe_ingredients", "stock_balances", "devices", "system_config", "tax_configurations"].includes(name)
      ? (name === "inventory" ? "item_code" : "id")
      : "created_at DESC");
  const r = await db.query(`SELECT * FROM ${tbl} WHERE tenant_id=$1 ORDER BY ${orderCol}, id LIMIT $2 OFFSET $3`, [tenantId, limit, offset]);
  return r.rows;
}

export async function upsertCollectionRecord(db, tenantId, actorId, name, idArg, body = {}) {
  if (!SUPPORTED_COLLECTIONS.has(name)) return null;
  const id = String(idArg || body.id || body.uuid || body.itemCode || body.item_code || `${name.slice(0, 4)}_${randomUUID().slice(0, 8)}`);

  if (OPERATIONAL_COLLECTIONS.has(name)) {
    const doc = { ...body, id, tenantId, tenant_id: tenantId, updatedAt: new Date().toISOString() };
    await db.query(
      `INSERT INTO anchor_local_operational_records (tenant_id, collection, id, data, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,NOW())
       ON CONFLICT (tenant_id, collection, id) DO UPDATE SET data=EXCLUDED.data, updated_at=NOW()`,
      [tenantId, name, id, JSON.stringify(doc)]
    );
    return doc;
  }

  switch (name) {
    case "cancellation_requests": {
      const st = String(body.status || "REQUESTED");
      await db.query(
        `INSERT INTO anchor_local_cancellation_requests (id,tenant_id,session_id,order_id,order_line_id,ticket_id,station,item_code,item_name,quantity,status,reason_code,decided_by,decided_at,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,decided_by=EXCLUDED.decided_by,decided_at=EXCLUDED.decided_at,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, body.sessionId || null, body.orderId || null, body.orderLineId || null, body.ticketId || null,
          String(body.station || "KITCHEN").toUpperCase() === "BAR" ? "BAR" : "KITCHEN",
          body.itemCode || null, body.itemName || null, Number(body.quantity || 0), st,
          body.reasonCode || null, body.decidedBy || null, body.decidedAt || null, JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "prepared_item_holds": {
      const reqId = body.sourceRequestId || body.source_request_id || null;
      let validReqId = null;
      if (reqId) {
        const chk = await db.query("SELECT 1 FROM anchor_local_cancellation_requests WHERE id=$1", [reqId]);
        if (chk.rowCount) validReqId = reqId;
      }
      await db.query(
        `INSERT INTO anchor_local_prepared_item_holds (id,tenant_id,source_session_id,source_order_id,source_order_line_id,source_ticket_id,source_request_id,station,item_code,item_name,quantity,status,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,data=EXCLUDED.data`,
        [id, tenantId, body.sourceSessionId || null, body.sourceOrderId || null, body.sourceOrderLineId || null,
          body.sourceTicketId || null, validReqId, String(body.station || "KITCHEN"),
          body.itemCode || null, body.itemName || null, Number(body.quantity || 0), String(body.status || "HELD"), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "disposition_policies": {
      await db.query(
        `INSERT INTO anchor_local_disposition_policies (id,tenant_id,data,updated_at)
         VALUES ($1,$2,$3::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "offers": {
      await db.query(
        `INSERT INTO anchor_local_offers (id,tenant_id,code,name,offer_type,status,priority,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code,name=EXCLUDED.name,offer_type=EXCLUDED.offer_type,status=EXCLUDED.status,priority=EXCLUDED.priority,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, body.code || null, String(body.name || ""),
          String(body.type || body.offerType || "PERCENT"), String(body.status || "ACTIVE"),
          parseInt(body.priority, 10) || 0, JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "invoice_corrections": {
      await db.query(
        `INSERT INTO anchor_local_invoice_corrections (id,tenant_id,invoice_id,session_id,correction_type,status,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, body.invoiceId || body.invoice_id || null, body.sessionId || body.session_id || null,
          body.correctionType || body.correction_type || "CREDIT_NOTE", String(body.status || "APPLIED"), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "commercial_waivers": {
      await db.query(
        `INSERT INTO anchor_local_commercial_waivers (id,tenant_id,session_id,bill_revision_id,waiver_type,amount,status,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,amount=EXCLUDED.amount,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, body.sessionId || null, body.billRevisionId || null, body.waiverType || "DISCOUNT",
          Number(body.amount || 0), String(body.status || "APPROVED"), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "shift_registers": {
      await db.query(
        `INSERT INTO anchor_local_shift_registers (id,tenant_id,status,opened_by,closed_by,data,closed_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,NOW())
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,closed_by=EXCLUDED.closed_by,closed_at=EXCLUDED.closed_at,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, String(body.status || "OPEN"), body.openedBy || actorId, body.closedBy || null, JSON.stringify({ ...body, id }), body.closedAt || null]
      );
      return { ...body, id };
    }
    case "attendance": {
      await db.query(
        `INSERT INTO anchor_local_attendance (id,tenant_id,employee_id,work_date,status,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, body.employeeId || body.employee_id || actorId, body.workDate || body.date || new Date().toISOString().slice(0, 10),
          String(body.status || "CLOCKED_IN"), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "devices": {
      await db.query(
        `INSERT INTO anchor_local_devices (id,tenant_id,device_name,device_type,status,data,last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET device_name=EXCLUDED.device_name,device_type=EXCLUDED.device_type,status=EXCLUDED.status,data=EXCLUDED.data,last_seen_at=NOW()`,
        [id, tenantId, body.deviceName || body.name || id, body.deviceType || "TERMINAL", String(body.status || "ACTIVE"), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "system_config": {
      await db.query(
        `INSERT INTO anchor_local_system_config (id,tenant_id,section,data,updated_at)
         VALUES ($1,$2,$3,$4::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET section=EXCLUDED.section,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, body.section || id, JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "tax_configurations": {
      await db.query(
        `INSERT INTO anchor_local_tax_configurations (id,tenant_id,data,updated_at)
         VALUES ($1,$2,$3::jsonb,NOW())
         ON CONFLICT (tenant_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "inventory": {
      const code = String(body.itemCode || body.item_code || id);
      const innerData = (body.data && typeof body.data === "object") ? { ...body.data } : {};
      delete innerData.data;
      const flatData = { ...innerData, ...body, itemCode: code };
      delete flatData.data;
      await db.query(
        `INSERT INTO anchor_local_inventory (uuid,tenant_id,item_code,item_name,item_type,category_code,base_uom,opening_stock,reorder_level,unit_valuation,default_location_code,default_supplier_code,status,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,NOW())
         ON CONFLICT (tenant_id,item_code) DO UPDATE SET item_name=EXCLUDED.item_name,item_type=EXCLUDED.item_type,category_code=EXCLUDED.category_code,base_uom=EXCLUDED.base_uom,reorder_level=EXCLUDED.reorder_level,unit_valuation=EXCLUDED.unit_valuation,status=EXCLUDED.status,data=EXCLUDED.data,updated_at=NOW()`,
        [body.uuid || id, tenantId, code, String(body.itemName || body.item_name || code), body.itemType || "RAW_MATERIAL",
          body.categoryCode || body.category_code || null, body.baseUom || body.base_uom || "KG",
          Number(body.openingStock || body.opening_stock || 0), Number(body.reorderLevel || body.reorder_level || 0),
          Number(body.unitValuation || body.unit_valuation || 0), body.defaultLocationCode || null, body.defaultSupplierCode || null,
          String(body.status || "ACTIVE"), JSON.stringify(flatData)]
      );
      return { ...flatData, id: body.id || id, uuid: body.uuid || id, itemCode: code };
    }
    case "stock_balances": {
      const loc = String(body.locationCode || body.location_code || "LOC-MWH");
      const code = String(body.itemCode || body.item_code || id);
      await db.query(
        `INSERT INTO anchor_local_stock_balances (id,tenant_id,location_code,item_code,quantity,unit_cost,valuation,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
         ON CONFLICT (tenant_id,location_code,item_code) DO UPDATE SET quantity=EXCLUDED.quantity,unit_cost=EXCLUDED.unit_cost,valuation=EXCLUDED.valuation,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, loc, code, Number(body.quantity || 0), Number(body.unitCost || body.unit_cost || 0), Number(body.valuation || 0), JSON.stringify({ ...body, id, locationCode: loc, itemCode: code })]
      );
      return { ...body, id };
    }
    case "stock_transactions": {
      const qty = Number(body.quantity ?? body.quantityDelta ?? body.quantity_delta ?? 1) || 1;
      const ucost = Number(body.unitCost ?? body.unit_cost ?? 0) || 0;
      const tcost = Number(body.totalCost ?? body.total_cost ?? (qty * ucost)) || 0;
      await db.query(
        `INSERT INTO anchor_local_stock_transactions
         (id,tenant_id,operation_id,transaction_type,status,reference_type,reference_id,item_code,item_name,location_code,quantity,uom,unit_cost,total_cost,performed_by,correlation_id,notes,data,occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19) ON CONFLICT DO NOTHING`,
        [id, tenantId, body.operationId || `op_${id}`, String(body.transactionType || body.txnType || body.txn_type || "ADJUSTMENT"),
          String(body.status || "POSTED"), String(body.referenceType || "MANUAL"), String(body.referenceId || id),
          String(body.itemCode || body.item_code || "UNKNOWN"), body.itemName || body.item_name || null,
          String(body.locationCode || body.location_code || "LOC-MWH"), qty, String(body.uom || "UNIT"),
          ucost, tcost, String(body.performedBy || actorId || "System"), body.correlationId || id,
          body.notes || null, JSON.stringify({ ...body, id }), body.occurredAt || new Date().toISOString()]
      );
      return { ...body, id };
    }
    case "purchase_orders": {
      await db.query(
        `INSERT INTO anchor_local_purchase_orders (id,tenant_id,po_number,supplier_code,supplier_name,status,total_amount,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET po_number=EXCLUDED.po_number,status=EXCLUDED.status,total_amount=EXCLUDED.total_amount,data=EXCLUDED.data,updated_at=NOW()`,
        [id, tenantId, String(body.poNumber || body.po_number || id), body.supplierCode || null, body.supplierName || null,
          String(body.status || "DRAFT"), Number(body.totalAmount || body.grandTotal || 0), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "goods_receipt_notes": {
      await db.query(
        `INSERT INTO anchor_local_goods_receipt_notes (id,tenant_id,grn_number,po_number,supplier_code,status,total_received_value,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
         ON CONFLICT (id) DO UPDATE SET grn_number=EXCLUDED.grn_number,status=EXCLUDED.status,total_received_value=EXCLUDED.total_received_value,data=EXCLUDED.data`,
        [id, tenantId, String(body.grnNumber || body.grn_number || id), body.poNumber || body.po_number || null, body.supplierCode || null,
          String(body.status || "POSTED"), Number(body.totalReceivedValue || body.totalAmount || 0), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "kitchen_menu_items": {
      const code = String(body.itemCode || body.item_code || id);
      await db.query(
        `INSERT INTO anchor_local_menu_items (id,tenant_id,item_code,item_name,category,description,selling_price,selling_price_ac,selling_price_non_ac,is_market_price,has_variants,variants,linked_inventory_sku,consumption_mode,recipe_id,tax_profile,dietary_type,routing,availability_status,lifecycle_status,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,NOW())
         ON CONFLICT (tenant_id,item_code) DO UPDATE SET
           item_name=EXCLUDED.item_name,category=EXCLUDED.category,description=EXCLUDED.description,
           selling_price=EXCLUDED.selling_price,selling_price_ac=EXCLUDED.selling_price_ac,selling_price_non_ac=EXCLUDED.selling_price_non_ac,
           is_market_price=EXCLUDED.is_market_price,has_variants=EXCLUDED.has_variants,variants=EXCLUDED.variants,
           linked_inventory_sku=EXCLUDED.linked_inventory_sku,consumption_mode=EXCLUDED.consumption_mode,recipe_id=EXCLUDED.recipe_id,
           tax_profile=EXCLUDED.tax_profile,dietary_type=EXCLUDED.dietary_type,routing=EXCLUDED.routing,
           availability_status=EXCLUDED.availability_status,lifecycle_status=EXCLUDED.lifecycle_status,
           data=EXCLUDED.data,updated_at=NOW()`,
        [body.id || id, tenantId, code, String(body.itemName || body.item_name || code), String(body.category || "GENERAL"),
          body.description || null, Number(body.sellingPrice ?? body.selling_price ?? 0) || 0,
          body.sellingPriceAC ?? body.selling_price_ac ?? null, body.sellingPriceNonAC ?? body.selling_price_non_ac ?? null,
          Boolean(body.isMarketPrice), Array.isArray(body.variants) && body.variants.length > 0, JSON.stringify(body.variants || []),
          body.linkedInventorySku || null, body.consumptionMode || null, body.recipeId || null,
          body.taxProfile || "GST_5", body.dietaryType || "VEG", body.routing || "KITCHEN_LINE",
          body.availabilityStatus || "AVAILABLE", body.lifecycleStatus || "ACTIVE", JSON.stringify({ ...body, id, itemCode: code })]
      );
      return { ...body, id, itemCode: code };
    }
    case "dining_areas": {
      await db.query(
        `INSERT INTO anchor_local_dining_areas (id,tenant_id,area_code,area_name,area_type,status,sort_order,pricing_mode,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
         ON CONFLICT (id) DO UPDATE SET area_code=EXCLUDED.area_code,area_name=EXCLUDED.area_name,area_type=EXCLUDED.area_type,status=EXCLUDED.status,pricing_mode=EXCLUDED.pricing_mode,data=EXCLUDED.data`,
        [id, tenantId, body.areaCode || body.area_code || null, String(body.areaName || body.area_name || id),
          body.areaType || null, body.status || "ACTIVE", Number(body.sortOrder || 0), body.pricingMode || null, JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "tables_master": {
      const code = String(body.tableCode || body.table_code || id);
      await db.query(
        `INSERT INTO anchor_local_tables (id,tenant_id,area_id,table_code,seats,shape,status,sort_order,table_number,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
         ON CONFLICT (tenant_id,table_code) DO UPDATE SET area_id=EXCLUDED.area_id,seats=EXCLUDED.seats,shape=EXCLUDED.shape,status=EXCLUDED.status,table_number=EXCLUDED.table_number,data=EXCLUDED.data`,
        [id, tenantId, body.areaId || body.area_id, code, Number(body.seats || 4), body.shape || "SQUARE",
          body.status || "ACTIVE", Number(body.sortOrder || 0), body.tableNumber || null, JSON.stringify({ ...body, id, tableCode: code })]
      );
      return { ...body, id };
    }
    case "storage_locations": {
      const code = String(body.locationCode || body.location_code || id);
      await db.query(
        `INSERT INTO anchor_local_storage_locations (id,tenant_id,location_code,location_name,storage_type,status,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
         ON CONFLICT (tenant_id,location_code) DO UPDATE SET location_name=EXCLUDED.location_name,storage_type=EXCLUDED.storage_type,status=EXCLUDED.status,data=EXCLUDED.data`,
        [id, tenantId, code, String(body.locationName || body.location_name || code), body.storageType || "WAREHOUSE", body.status || "ACTIVE", JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "suppliers": {
      const code = String(body.supplierCode || body.supplier_code || id);
      await db.query(
        `INSERT INTO anchor_local_suppliers (id,tenant_id,supplier_code,supplier_name,status,data)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb)
         ON CONFLICT (tenant_id,supplier_code) DO UPDATE SET supplier_name=EXCLUDED.supplier_name,status=EXCLUDED.status,data=EXCLUDED.data`,
        [id, tenantId, code, String(body.supplierName || body.supplier_name || code), body.status || "ACTIVE", JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "inventory_categories": {
      const code = String(body.categoryCode || body.category_code || id);
      await db.query(
        `INSERT INTO anchor_local_inventory_categories (id,tenant_id,category_code,category_name,data)
         VALUES ($1,$2,$3,$4,$5::jsonb)
         ON CONFLICT (tenant_id,category_code) DO UPDATE SET category_name=EXCLUDED.category_name,data=EXCLUDED.data`,
        [id, tenantId, code, String(body.categoryName || body.category_name || code), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "inventory_uoms": {
      const code = String(body.uomCode || body.uom_code || id);
      await db.query(
        `INSERT INTO anchor_local_inventory_uoms (id,tenant_id,uom_code,uom_name,data)
         VALUES ($1,$2,$3,$4,$5::jsonb)
         ON CONFLICT (tenant_id,uom_code) DO UPDATE SET uom_name=EXCLUDED.uom_name,data=EXCLUDED.data`,
        [id, tenantId, code, String(body.uomName || body.uom_name || code), JSON.stringify({ ...body, id })]
      );
      return { ...body, id };
    }
    case "recipes": {
      const recipeCode = String(body.recipeCode || body.recipe_code || id);
      const recipeName = String(body.recipeName || body.recipe_name || recipeCode);
      const menuItemId = body.menuItemId || body.menu_item_id || null;
      const version = String(body.version || "v1.0");
      const status = String(body.status || "DRAFT").toUpperCase();
      const yieldQty = Number(body.yieldQuantity ?? body.yield_quantity ?? 1) || 1;
      const yieldUom = String(body.yieldUom || body.yield_uom || "PORTION");
      const portionCount = Math.max(1, parseInt(body.portionCount ?? body.portion_count ?? 1, 10) || 1);
      const prepMins = Math.max(0, parseInt(body.prepTimeMinutes ?? body.prep_time_minutes ?? 15, 10) || 0);
      const cookMins = Math.max(0, parseInt(body.cookTimeMinutes ?? body.cook_time_minutes ?? 15, 10) || 0);
      const totalCost = Number(body.totalCost ?? body.total_cost ?? 0) || 0;
      const costPerPortion = Number(body.costPerPortion ?? body.cost_per_portion ?? 0) || 0;
      const costSnapshot = body.costSnapshotAtApproval ?? body.cost_snapshot_at_approval ?? null;
      const instructions = body.instructions ?? null;
      await db.query(
        `INSERT INTO anchor_local_recipes
         (id,tenant_id,recipe_code,recipe_name,menu_item_id,version,status,yield_quantity,yield_uom,portion_count,
          prep_time_minutes,cook_time_minutes,total_cost,cost_per_portion,cost_snapshot_at_approval,instructions,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET
           recipe_code=EXCLUDED.recipe_code,
           recipe_name=EXCLUDED.recipe_name,
           menu_item_id=EXCLUDED.menu_item_id,
           version=EXCLUDED.version,
           status=EXCLUDED.status,
           yield_quantity=EXCLUDED.yield_quantity,
           yield_uom=EXCLUDED.yield_uom,
           portion_count=EXCLUDED.portion_count,
           prep_time_minutes=EXCLUDED.prep_time_minutes,
           cook_time_minutes=EXCLUDED.cook_time_minutes,
           total_cost=EXCLUDED.total_cost,
           cost_per_portion=EXCLUDED.cost_per_portion,
           cost_snapshot_at_approval=EXCLUDED.cost_snapshot_at_approval,
           instructions=EXCLUDED.instructions,
           data=EXCLUDED.data,
           updated_at=NOW()`,
        [
          id, tenantId, recipeCode, recipeName, menuItemId, version, status, yieldQty, yieldUom, portionCount,
          prepMins, cookMins, totalCost, costPerPortion, costSnapshot ? JSON.stringify(costSnapshot) : null,
          instructions, JSON.stringify({ ...body, id, recipeCode, recipeName, menuItemId, status })
        ]
      );
      if (Array.isArray(body.ingredients)) {
        await db.query("DELETE FROM anchor_local_recipe_ingredients WHERE tenant_id=$1 AND recipe_id=$2", [tenantId, id]);
        for (const ing of body.ingredients) {
          const itemCode = String(ing.inventoryItemCode || ing.inventory_item_code || "");
          if (!itemCode) continue;
          const ingId = String(ing.id || `ri-${id}-${itemCode}`);
          const itemName = String(ing.inventoryItemName || ing.inventory_item_name || itemCode);
          const itemType = String(ing.itemType || ing.item_type || "RAW_MATERIAL");
          const qty = Number(ing.quantity ?? 0) || 0;
          const uom = String(ing.uom || ing.baseUom || "KG");
          const wastage = Number(ing.recipeWastagePercent ?? ing.recipe_wastage_percent ?? 0) || 0;
          const unitCost = Number(ing.unitCost ?? ing.unit_cost_snapshot ?? 0) || 0;
          const lineCost = Number(ing.lineCost ?? ing.line_cost ?? (qty * unitCost)) || 0;
          await db.query(
            `INSERT INTO anchor_local_recipe_ingredients
             (id,recipe_id,tenant_id,inventory_item_code,inventory_item_name,item_type,quantity,uom,recipe_wastage_percent,unit_cost_snapshot,line_cost,data)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
             ON CONFLICT (id) DO UPDATE SET
               inventory_item_code=EXCLUDED.inventory_item_code,
               inventory_item_name=EXCLUDED.inventory_item_name,
               item_type=EXCLUDED.item_type,
               quantity=EXCLUDED.quantity,
               uom=EXCLUDED.uom,
               recipe_wastage_percent=EXCLUDED.recipe_wastage_percent,
               unit_cost_snapshot=EXCLUDED.unit_cost_snapshot,
               line_cost=EXCLUDED.line_cost,
               data=EXCLUDED.data`,
            [ingId, id, tenantId, itemCode, itemName, itemType, qty, uom, wastage, unitCost, lineCost, JSON.stringify({ ...ing, id: ingId, recipeId: id })]
          );
        }
      }
      return { ...body, id, recipeCode, recipeName, menuItemId, status };
    }
    case "recipe_ingredients": {
      const recipeId = String(body.recipeId || body.recipe_id || "");
      const itemCode = String(body.inventoryItemCode || body.inventory_item_code || "");
      const itemName = String(body.inventoryItemName || body.inventory_item_name || itemCode);
      const itemType = String(body.itemType || body.item_type || "RAW_MATERIAL");
      const qty = Number(body.quantity ?? 0) || 0;
      const uom = String(body.uom || body.baseUom || "KG");
      const wastage = Number(body.recipeWastagePercent ?? body.recipe_wastage_percent ?? 0) || 0;
      const unitCost = Number(body.unitCost ?? body.unit_cost_snapshot ?? 0) || 0;
      const lineCost = Number(body.lineCost ?? body.line_cost ?? (qty * unitCost)) || 0;
      await db.query(
        `INSERT INTO anchor_local_recipe_ingredients
         (id,recipe_id,tenant_id,inventory_item_code,inventory_item_name,item_type,quantity,uom,recipe_wastage_percent,unit_cost_snapshot,line_cost,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           inventory_item_code=EXCLUDED.inventory_item_code,
           inventory_item_name=EXCLUDED.inventory_item_name,
           item_type=EXCLUDED.item_type,
           quantity=EXCLUDED.quantity,
           uom=EXCLUDED.uom,
           recipe_wastage_percent=EXCLUDED.recipe_wastage_percent,
           unit_cost_snapshot=EXCLUDED.unit_cost_snapshot,
           line_cost=EXCLUDED.line_cost,
           data=EXCLUDED.data`,
        [id, recipeId, tenantId, itemCode, itemName, itemType, qty, uom, wastage, unitCost, lineCost, JSON.stringify({ ...body, id, recipeId })]
      );
      return { ...body, id, recipeId };
    }
    default:
      return null;
  }
}

export async function deleteCollectionRecord(db, tenantId, name, id) {
  if (!SUPPORTED_COLLECTIONS.has(name)) return null;
  if (OPERATIONAL_COLLECTIONS.has(name)) {
    await db.query("DELETE FROM anchor_local_operational_records WHERE tenant_id=$1 AND collection=$2 AND id=$3", [tenantId, name, id]);
    return true;
  }
  const tableMap = {
    cancellation_requests: "anchor_local_cancellation_requests",
    prepared_item_holds: "anchor_local_prepared_item_holds",
    disposition_policies: "anchor_local_disposition_policies",
    invoice_corrections: "anchor_local_invoice_corrections",
    commercial_waivers: "anchor_local_commercial_waivers",
    shift_registers: "anchor_local_shift_registers",
    attendance: "anchor_local_attendance",
    devices: "anchor_local_devices",
    system_config: "anchor_local_system_config",
    offers: "anchor_local_offers",
    purchase_orders: "anchor_local_purchase_orders",
    goods_receipt_notes: "anchor_local_goods_receipt_notes",
    kitchen_menu_items: "anchor_local_menu_items",
    dining_areas: "anchor_local_dining_areas",
    tables_master: "anchor_local_tables",
    inventory: "anchor_local_inventory",
    recipes: "anchor_local_recipes",
    recipe_ingredients: "anchor_local_recipe_ingredients"
  };
  const tbl = tableMap[name];
  if (!tbl) return false;
  const col = tbl === "anchor_local_inventory" ? "item_code" : "id";
  await db.query(`DELETE FROM ${tbl} WHERE tenant_id=$1 AND ${col}=$2`, [tenantId, id]);
  return true;
}
