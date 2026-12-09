/**
 * Supabase Cloud Data Adapter
 * Bridges DataGateway requests to live Supabase REST API endpoints.
 */
import { reportNonFatal } from '../../observability/errorReporter.js';

export class SupabaseDataAdapter {
  constructor(client) {
    this.client = client;
  }

  _resolveTable(collection) {
    if (collection === 'supplier_catalogue') return 'supplier_catalog';
    if (collection === 'inventory_items') return 'inventory';
    if (collection === 'categories') return 'inventory_categories';
    if (collection === 'goods_received_notes') return 'goods_receipt_notes';
    return collection;
  }

  async getCollection(collection, tenantId = null) {
    const targetTable = this._resolveTable(collection);
    const virtualCollections = [
      'sessions', 'table_runtime_states',
      'stock_requisitions', 'menu_catalog'
    ];
    // roles, devices and system_config are now real cloud tables (see
    // supabase/production_hardening.sql) so they read/write through the gateway
    // like every other collection - this is what makes config, devices and the
    // role catalog shared across devices instead of per-device offline only.
    if (!this.client || virtualCollections.includes(targetTable)) {
      return { success: true, data: [] };
    }
    
    try {
      const res = await this.client.fetchTableData(targetTable);
      if (!res || !res.success || !Array.isArray(res.data)) {
        return { success: false, error: res?.error || 'FETCH_TABLE_DATA_FAILED', data: null };
      }
      
      let list = res.data.map(row => {
        let item = (row && row.data) ? { ...row.data, ...row } : { ...row };
        if (item.tenant_id && !item.tenantId) item.tenantId = item.tenant_id;
        if (item.identity_id && !item.identityId) item.identityId = item.identity_id;
        if (item.pin_hash && !item.pinHash) item.pinHash = item.pin_hash;
        if (item.role_id && !item.roleId) item.roleId = item.role_id;
        if (item.workspace_default && !item.workspaceDefault) item.workspaceDefault = item.workspace_default;
        if (item.employee_code && !item.employeeCode) item.employeeCode = item.employee_code;
        if (item.admin_name && !item.adminName) item.adminName = item.admin_name;
        if (item.admin_pin && !item.adminPin) item.adminPin = item.admin_pin;

        if (item.po_number && !item.poNumber) item.poNumber = item.po_number;
        if (item.grn_number && !item.grnNumber) item.grnNumber = item.grn_number;
        if (item.supplier_code && !item.supplierCode) item.supplierCode = item.supplier_code;
        if (item.supplier_name && !item.supplierName) item.supplierName = item.supplier_name;
        if (item.total_amount && !item.grandTotal) item.grandTotal = parseFloat(item.total_amount);
        if (item.grand_total && !item.grandTotal) item.grandTotal = parseFloat(item.grand_total);
        if (item.total_received_value && !item.totalAmount) item.totalAmount = parseFloat(item.total_received_value);

        if (item.item_code && !item.itemCode) item.itemCode = item.item_code;
        if (item.location_code && !item.locationCode) item.locationCode = item.location_code;
        if (item.unit_cost && !item.unitCost) item.unitCost = parseFloat(item.unit_cost);

        // Kitchen domain: kitchen_menu_items. The normalized SQL columns are
        // authoritative; always overwrite camelCase values from the JSONB mirror
        // so an older data snapshot cannot mask a successful price/name edit.
        if (item.item_name !== undefined && item.item_name !== null) item.itemName = item.item_name;
        if (item.description !== undefined && item.description !== null) item.description = item.description;
        if (item.selling_price !== undefined && item.selling_price !== null) item.sellingPrice = parseFloat(item.selling_price);
        if (item.selling_price_ac !== undefined) item.sellingPriceAC = item.selling_price_ac === null ? null : parseFloat(item.selling_price_ac);
        if (item.selling_price_non_ac !== undefined) item.sellingPriceNonAC = item.selling_price_non_ac === null ? null : parseFloat(item.selling_price_non_ac);
        if (item.tax_profile && !item.taxProfile) item.taxProfile = item.tax_profile;
        if (item.dietary_type && !item.dietaryType) item.dietaryType = item.dietary_type;
        if (item.portion_size && !item.portionSize) item.portionSize = item.portion_size;
        if (item.availability_status && !item.availabilityStatus) item.availabilityStatus = item.availability_status;
        if (item.lifecycle_status && !item.lifecycleStatus) item.lifecycleStatus = item.lifecycle_status;
        if (item.recipe_id !== undefined && item.recipeId === undefined) item.recipeId = item.recipe_id;
        if (item.recipe_notes !== undefined && item.recipeNotes === undefined) item.recipeNotes = item.recipe_notes;
        if (item.spiciness_level && !item.spicinessLevel) item.spicinessLevel = item.spiciness_level;
        if (item.tenant_id && !item.tenantId) item.tenantId = item.tenant_id;
        if (item.production_area && !item.productionArea) item.productionArea = item.production_area;
        if (item.routing && !item.productionArea && item.routing === 'BAR') item.productionArea = 'BAR';
        if (item.data && typeof item.data === 'object') {
          if (Array.isArray(item.data.variants) && (!item.variants || item.variants.length === 0)) {
            item.variants = item.data.variants;
          }
          if (item.data.recipeId && !item.recipeId) {
            item.recipeId = item.data.recipeId;
          }
        }
        if (row.recipe_id && !item.recipeId) item.recipeId = row.recipe_id;

        // Kitchen domain: recipes
        if (item.recipe_code && !item.recipeCode) item.recipeCode = item.recipe_code;
        if (item.recipe_name && !item.recipeName) item.recipeName = item.recipe_name;
        if (item.menu_item_id && !item.menuItemId) item.menuItemId = item.menu_item_id;
        if (item.menu_item_code && !item.menuItemCode) item.menuItemCode = item.menu_item_code;
        if (item.yield_quantity !== undefined && item.yieldQuantity === undefined) item.yieldQuantity = parseFloat(item.yield_quantity);
        if (item.yield_uom && !item.yieldUom) item.yieldUom = item.yield_uom;
        if (item.portion_count !== undefined && item.portionCount === undefined) item.portionCount = parseInt(item.portion_count);
        if (item.total_cost !== undefined && item.totalCost === undefined) item.totalCost = parseFloat(item.total_cost);
        if (item.cost_per_portion !== undefined && item.costPerPortion === undefined) item.costPerPortion = parseFloat(item.cost_per_portion);
        if (item.data && typeof item.data === 'object') {
          if (item.data.variantId && !item.variantId) item.variantId = item.data.variantId;
          if (item.data.variant_id && !item.variantId) item.variantId = item.data.variant_id;
          if (item.data.variantName && !item.variantName) item.variantName = item.data.variantName;
          if (item.data.variant_name && !item.variantName) item.variantName = item.data.variant_name;
          if (item.data.glassware && !item.glassware) item.glassware = item.data.glassware;
          if (item.data.revision && !item.revision) item.revision = item.data.revision;
          if (item.data.revisionNumber && !item.revision) item.revision = item.data.revisionNumber;
          if (Array.isArray(item.data.ingredients) && (!item.ingredients || item.ingredients.length === 0)) {
            item.ingredients = item.data.ingredients;
          }
        }
        // Top-level status always governs over stale embedded data.status
        if (row.status) {
          item.status = row.status;
          if (item.data && typeof item.data === 'object') item.data.status = row.status;
        }

        // Kitchen domain: recipe_ingredients
        if (item.inventory_item_code && !item.inventoryItemCode) item.inventoryItemCode = item.inventory_item_code;
        if (item.inventory_item_name && !item.inventoryItemName) item.inventoryItemName = item.inventory_item_name;
        if (item.unit_cost_snapshot !== undefined && item.unitCost === undefined) item.unitCost = parseFloat(item.unit_cost_snapshot);
        if (item.recipe_wastage_percent !== undefined && item.recipeWastagePercent === undefined) item.recipeWastagePercent = parseFloat(item.recipe_wastage_percent);
        if (item.line_cost !== undefined && item.lineCost === undefined) item.lineCost = parseFloat(item.line_cost);

        // Kitchen domain: orders
        if (collection === 'orders') {
          if (item.order_number && !item.orderNumber) item.orderNumber = item.order_number;
          if (item.table_code && !item.tableCode) item.tableCode = item.table_code;
          if (item.table_id && !item.tableCode) item.tableCode = item.table_id;
          if (item.data?.tableCode && !item.tableCode) item.tableCode = item.data.tableCode;

          // Multi-layer session ID extraction (backward & forward compatible)
          const resolvedSessionId = item.sessionId ||
            item.session_id ||
            item.data?.sessionId ||
            item.data?.session_id ||
            (Array.isArray(item.tickets) && item.tickets[0]?.sessionId) ||
            (Array.isArray(item.data?.tickets) && item.data.tickets[0]?.sessionId) ||
            null;

          if (resolvedSessionId) {
            item.sessionId = resolvedSessionId;
            item.session_id = resolvedSessionId;
          }

          if (!item.orderId) item.orderId = item.id;
          if (!item.tableNumber) {
            item.tableNumber = item.data?.tableNumber || (item.tableCode ? parseInt(item.tableCode.replace(/\D/g, '')) : null) || 1;
          }
          if (!item.waiterId) {
            item.waiterId = item.waiter_id || item.data?.waiterId || item.data?.waiter_id;
          }
          if (item.data && Array.isArray(item.data.items) && (!item.items || item.items.length === 0)) {
            item.items = item.data.items;
          }
          if (item.data && Array.isArray(item.data.tickets) && (!item.tickets || item.tickets.length === 0)) {
            item.tickets = item.data.tickets;
          }
          if (!item.totalAmount && item.total_amount) item.totalAmount = parseFloat(item.total_amount);
        }

        // Operational domain: table_sessions
        if (collection === 'table_sessions') {
          if (item.table_number && !item.tableNumber) item.tableNumber = parseInt(item.table_number);
          if (item.table_code && !item.tableCode) item.tableCode = item.table_code;
          if (item.assigned_waiter_id && !item.assignedWaiterId) item.assignedWaiterId = item.assigned_waiter_id;
          if (item.guest_count && !item.guestCount) item.guestCount = parseInt(item.guest_count);
          if (!item.sessionId) item.sessionId = item.id;
        }

        // Financial domain: bill_revisions
        if (collection === 'bill_revisions') {
          if (item.session_id && !item.sessionId) item.sessionId = item.session_id;
          if (item.bill_number && !item.billNumber) item.billNumber = item.bill_number;
          if (item.revision_number !== undefined && item.revisionNumber === undefined) item.revisionNumber = parseInt(item.revision_number);
          if (item.grand_total !== undefined && item.grandTotal === undefined) item.grandTotal = parseFloat(item.grand_total);
          if (item.revision_status && !item.revisionStatus) item.revisionStatus = item.revision_status;
          if (!item.revisionId) item.revisionId = item.id;
        }

        // Financial domain: invoices
        if (collection === 'invoices') {
          if (item.session_id && !item.sessionId) item.sessionId = item.session_id;
          if (item.invoice_number && !item.invoiceNumber) item.invoiceNumber = item.invoice_number;
          if (item.bill_number && !item.billNumber) item.billNumber = item.bill_number;
          if (item.grand_total !== undefined && item.grandTotal === undefined) item.grandTotal = parseFloat(item.grand_total);
        }

        // Financial domain: payments
        if (collection === 'payments') {
          if (item.session_id && !item.sessionId) item.sessionId = item.session_id;
          if (item.bill_number && !item.billNumber) item.billNumber = item.bill_number;
          if (item.invoice_number && !item.invoiceNumber) item.invoiceNumber = item.invoice_number;
          if (Array.isArray(item.invoice_numbers) && !Array.isArray(item.invoiceNumbers)) item.invoiceNumbers = item.invoice_numbers;
          if (!Array.isArray(item.invoiceNumbers) && item.data && Array.isArray(item.data.invoiceNumbers)) item.invoiceNumbers = item.data.invoiceNumbers;
          if (item.payment_method && !item.paymentMethod) item.paymentMethod = item.payment_method;
          if (!item.paymentId) item.paymentId = item.id;
        }

        // Cancellation workflow domains: the full camelCase record is carried in the
        // data JSONB; backfill any camel key missing from the physical snake columns.
        if (collection === 'cancellation_requests' || collection === 'prepared_item_holds' || collection === 'disposition_policies') {
          if (item.data && typeof item.data === 'object') {
            Object.keys(item.data).forEach(k => {
              if (k !== 'data' && item[k] === undefined) item[k] = item.data[k];
            });
          }
        }

        // Inventory Requests domain: inventory_requests
        if (item.request_number && !item.requestNumber) item.requestNumber = item.request_number;
        if (item.request_number && !item.reqCode) item.reqCode = item.request_number;
        if (item.source_location && !item.sourceLocation) item.sourceLocation = item.source_location;
        if (item.destination_location && !item.destinationLocation) item.destinationLocation = item.destination_location;
        
        // Stock Ledger domain: stock_operations & stock_transactions
        if (item.operation_id && !item.operationId) item.operationId = item.operation_id;
        if (item.operation_type && !item.operationType) item.operationType = item.operation_type;
        if (item.transaction_type && !item.transactionType) item.transactionType = item.transaction_type;
        if (item.reference_type && !item.referenceType) item.referenceType = item.reference_type;
        if (item.reference_id && !item.referenceId) item.referenceId = item.reference_id;
        if (item.reference_line_id && !item.referenceLineId) item.referenceLineId = item.reference_line_id;
        if (item.reversal_of_operation_id && !item.reversalOfOperationId) item.reversalOfOperationId = item.reversal_of_operation_id;
        if (item.reversal_reason && !item.reversalReason) item.reversalReason = item.reversal_reason;
        if (item.occurred_at && !item.occurredAt) item.occurredAt = item.occurred_at;
        if (item.performed_by && !item.performedBy) item.performedBy = item.performed_by;
        if (item.total_cost !== undefined && item.totalCost === undefined) item.totalCost = parseFloat(item.total_cost);

        // Normalize tenant restaurant name from patchObj or default
        if (collection === 'tenants') {
          item.name = item.name || (item.patchObj?.header ? item.patchObj.header.replace(/^Welcome to\s+/i, '') : 'Anchor Bistro & Cafe');
          item.currency = item.currency || 'INR (₹)';
          item.timezone = item.timezone || 'Asia/Kolkata';
        }
        return item;
      });

      // Payments keep their original primary invoice_number for compatibility.
      // Enrich the read model from the append-only bridge so historical and
      // future split settlements expose every linked fiscal document.
      if (collection === 'payments' && this.client && typeof this.client.fetchTableData === 'function') {
        try {
          const linkRes = await this.client.fetchTableData('payment_invoice_links');
          if (linkRes && linkRes.success && Array.isArray(linkRes.data)) {
            const linksByPayment = new Map();
            linkRes.data.forEach(link => {
              const paymentId = link.payment_id || link.paymentId;
              const invoiceNumber = link.invoice_number || link.invoiceNumber;
              if (!paymentId || !invoiceNumber) return;
              const values = linksByPayment.get(paymentId) || [];
              values.push(invoiceNumber);
              linksByPayment.set(paymentId, values);
            });
            list = list.map(payment => {
              const linked = linksByPayment.get(payment.id) || [];
              const invoiceNumbers = Array.from(new Set([
                ...(Array.isArray(payment.invoiceNumbers) ? payment.invoiceNumbers : []),
                ...(Array.isArray(payment.invoice_numbers) ? payment.invoice_numbers : []),
                ...(payment.invoiceNumber ? [payment.invoiceNumber] : []),
                ...linked
              ]));
              return { ...payment, invoiceNumbers };
            });
          }
        } catch (linkError) {
          console.warn('[SupabaseDataAdapter] Payment invoice-link enrichment failed:', linkError.message);
        }
      }

      if (tenantId) {
        list = list.filter(item => {
          const t = item.tenantId || item.tenant_id;
          if (t) return t === tenantId;
          return collection === 'tenants' || collection === 'system_config';
        });
      }
      return { success: true, data: list };
    } catch (e) {
      console.warn(`[SupabaseDataAdapter] Exception fetching collection "${collection}":`, e.message);
      // Stage 4: previously a silent swallow; report so cloud read failures are
      // visible in production telemetry.
      reportNonFatal(e, { scope: 'supabaseDataAdapter.getCollection', collection, tenantId, fingerprint: 'cloud-read-failed' });
      return { success: false, error: e.message || String(e), data: null };
    }
  }

  async getById(collection, id, tenantId = null) {
    const res = await this.getCollection(collection, tenantId);
    const list = (res && res.success && Array.isArray(res.data)) ? res.data : (Array.isArray(res) ? res : []);
    return list.find(item => item.id === id || item.tenant_id === id || item.uuid === id || item.itemCode === id) || null;
  }

  async create(collection, record) {
    const targetTable = this._resolveTable(collection);
    if (!this.client || targetTable === 'sessions') return record;
    // Stage 2B/3: surface real failures instead of swallowing them, so the
    // DataGateway queues an offline job and the flush retries it. The client
    // returns { success, ... }; a false success is a failure to propagate.
    const res = await this.client.createRecord(targetTable, record);
    if (res && res.success) return res.data || record;
    const err = new Error((res && res.error) || `CLOUD_CREATE_FAILED:${targetTable}`);
    err.status = res && res.status;
    throw err;
  }

  async update(collection, id, patch) {
    const targetTable = this._resolveTable(collection);
    if (!this.client || targetTable === 'sessions') return patch;
    const res = await this.client.updateRecord(targetTable, id, patch);
    if (res && res.success) return res.data || patch;
    const err = new Error((res && res.error) || `CLOUD_UPDATE_FAILED:${targetTable}`);
    err.status = res && res.status;
    throw err;
  }

  async delete(collection, id) {
    const targetTable = this._resolveTable(collection);
    if (!this.client || targetTable === 'sessions') return true;
    const filter = (this.client && typeof this.client.getFilterKey === 'function') ? this.client.getFilterKey(targetTable, id) : (targetTable === 'tenants' ? `tenant_id=eq.${id}` : `id=eq.${id}`);
    const res = await this.client.deleteRecords(targetTable, filter);
    if (res && res.success) return true;
    const err = new Error((res && res.error) || `CLOUD_DELETE_FAILED:${targetTable}`);
    err.status = res && res.status;
    throw err;
  }

  async rpc(fnName, params = {}) {
    if (!this.client || typeof this.client.rpc !== 'function') {
      return { success: false, error: 'RPC_NOT_SUPPORTED' };
    }
    return this.client.rpc(fnName, params);
  }
}
