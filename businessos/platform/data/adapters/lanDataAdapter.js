/**
 * BusinessOS Platform - LAN DataAdapter (Phase 3b)
 *
 * Implements the DataGateway remote adapter contract against the local Anchor LAN
 * HTTP API (/api/*) instead of Supabase. Never touches cloud URLs or anon keys.
 */
import { runtimeConfig } from '../../cloud/runtimeConfig.js';

export class LanDataAdapter {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.fetchImpl = options.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.getToken = options.getToken || (() => runtimeConfig.getAccessToken());
    this._pendingPinHashes = new Map();
  }

  _normalizeRow(row) {
    if (!row || typeof row !== 'object') return row;
    const payload = (row.payload && typeof row.payload === 'object') ? row.payload : {};
    const data = (row.data && typeof row.data === 'object') ? row.data : {};
    const item = { ...payload, ...data, ...row };
    if (item.station && !item.destination) item.destination = item.station;
    if (item.id && !item.ticketId && (item.station || item.destination)) item.ticketId = item.id;
    if (Array.isArray(item.tickets)) {
      item.tickets = item.tickets.map(t => (t && typeof t === 'object')
        ? { ...t, ticketId: t.ticketId || t.id, destination: t.destination || t.station }
        : t);
    }
    if (item.tenant_id && !item.tenantId) item.tenantId = item.tenant_id;
    if (item.identity_id && !item.identityId) item.identityId = item.identity_id;
    if (item.employee_id && !item.employeeId) item.employeeId = item.employee_id;
    if (item.role_id && !item.roleId) item.roleId = item.role_id;
    if (item.workspace_default && !item.workspaceDefault) item.workspaceDefault = item.workspace_default;
    if (item.employee_code && !item.employeeCode) item.employeeCode = item.employee_code;
    if (item.area_id && !item.areaId) item.areaId = item.area_id;
    if (item.area_code && !item.areaCode) item.areaCode = item.area_code;
    if (item.area_name && !item.areaName) item.areaName = item.area_name;
    if (item.area_type && !item.areaType) item.areaType = item.area_type;
    if (item.pricing_mode !== undefined && item.pricingMode === undefined) item.pricingMode = item.pricing_mode;
    if (item.table_id && !item.tableId) item.tableId = item.table_id;
    if (item.table_code && !item.tableCode) item.tableCode = item.table_code;
    if (item.table_number !== undefined && item.tableNumber === undefined) item.tableNumber = item.table_number;
    if (item.waiter_id && !item.waiterId) item.waiterId = item.waiter_id;
    if ((item.waiterId || item.waiter_id) && !item.assignedWaiterId) item.assignedWaiterId = item.waiterId || item.waiter_id;
    if (item.waiter_name && !item.waiterName) item.waiterName = item.waiter_name;
    if (item.menu_item_id && !item.menuItemId) item.menuItemId = item.menu_item_id;
    if (item.recipe_code && !item.recipeCode) item.recipeCode = item.recipe_code;
    if (item.recipe_name && !item.recipeName) item.recipeName = item.recipe_name;
    if (item.yield_quantity !== undefined && item.yieldQuantity === undefined) item.yieldQuantity = Number(item.yield_quantity);
    if (item.yield_uom && !item.yieldUom) item.yieldUom = item.yield_uom;
    if (item.portion_count !== undefined && item.portionCount === undefined) item.portionCount = Number(item.portion_count);
    if (item.total_cost !== undefined && item.totalCost === undefined) item.totalCost = Number(item.total_cost);
    if (item.cost_per_portion !== undefined && item.costPerPortion === undefined) item.costPerPortion = Number(item.cost_per_portion);
    if (item.recipe_id && !item.recipeId) item.recipeId = item.recipe_id;
    if (item.inventory_item_code && !item.inventoryItemCode) item.inventoryItemCode = item.inventory_item_code;
    if (item.inventory_item_name && !item.inventoryItemName) item.inventoryItemName = item.inventory_item_name;
    if (item.item_type && !item.itemType) item.itemType = item.item_type;
    if (item.item_code && !item.itemCode) item.itemCode = item.item_code;
    if (item.item_name && !item.itemName) item.itemName = item.item_name;
    if (item.location_code && !item.locationCode) item.locationCode = item.location_code;
    if (item.location_name && !item.locationName) item.locationName = item.location_name;
    if (item.recipe_wastage_percent !== undefined && item.recipeWastagePercent === undefined) item.recipeWastagePercent = Number(item.recipe_wastage_percent);
    if (item.unit_cost_snapshot !== undefined && item.unitCost === undefined) item.unitCost = Number(item.unit_cost_snapshot);
    if (item.line_cost !== undefined && item.lineCost === undefined) item.lineCost = Number(item.line_cost);
    if (row.session_id !== undefined && row.session_id !== null) item.sessionId = row.session_id;
    if (item.order_id && !item.orderId) item.orderId = item.order_id;
    if (item.order_number && !item.orderNumber) item.orderNumber = item.order_number;
    if (item.ticket_number && !item.ticketNumber) item.ticketNumber = item.ticket_number;
    if (item.invoice_id && !item.invoiceId) item.invoiceId = item.invoice_id;
    if (item.invoice_number && !item.invoiceNumber) item.invoiceNumber = item.invoice_number;
    if (item.bill_number && !item.billNumber) item.billNumber = item.bill_number;
    if (item.bill_class && !item.billClass) item.billClass = item.bill_class;
    if (item.item_code && !item.itemCode) item.itemCode = item.item_code;
    if (item.item_name !== undefined && item.item_name !== null) item.itemName = item.item_name;
    if (item.selling_price !== undefined && item.selling_price !== null) item.sellingPrice = parseFloat(item.selling_price);
    if (item.selling_price_ac !== undefined) item.sellingPriceAC = item.selling_price_ac === null ? null : parseFloat(item.selling_price_ac);
    if (item.selling_price_non_ac !== undefined) item.sellingPriceNonAC = item.selling_price_non_ac === null ? null : parseFloat(item.selling_price_non_ac);
    if (item.tax_profile && !item.taxProfile) item.taxProfile = item.tax_profile;
    if (item.dietary_type && !item.dietaryType) item.dietaryType = item.dietary_type;
    // Canonical local PostgreSQL columns override stale embedded JSON values.
    if (row.availability_status !== undefined && row.availability_status !== null) item.availabilityStatus = row.availability_status;
    else if (item.availability_status && !item.availabilityStatus) item.availabilityStatus = item.availability_status;
    if (row.lifecycle_status !== undefined && row.lifecycle_status !== null) item.lifecycleStatus = row.lifecycle_status;
    else if (item.lifecycle_status && !item.lifecycleStatus) item.lifecycleStatus = item.lifecycle_status;
    if (item.location_code && !item.locationCode) item.locationCode = item.location_code;
    if (item.unit_cost !== undefined && item.unitCost === undefined) item.unitCost = parseFloat(item.unit_cost);
    if (item.grand_total !== undefined && item.grandTotal === undefined) item.grandTotal = parseFloat(item.grand_total);
    if (item.total_amount !== undefined && item.totalAmount === undefined) item.totalAmount = parseFloat(item.total_amount);
    if (item.recipe_id && !item.recipeId) item.recipeId = item.recipe_id;
    if (item.recipe_code && !item.recipeCode) item.recipeCode = item.recipe_code;
    if (item.recipe_name && !item.recipeName) item.recipeName = item.recipe_name;
    if (item.menu_item_id && !item.menuItemId) item.menuItemId = item.menu_item_id;
    if (item.inventory_item_code && !item.inventoryItemCode) item.inventoryItemCode = item.inventory_item_code;
    if (item.inventory_item_name && !item.inventoryItemName) item.inventoryItemName = item.inventory_item_name;
    if (item.revision_number !== undefined && item.revisionNumber === undefined) item.revisionNumber = Number(item.revision_number);
    if (item.revision_status && !item.revisionStatus) item.revisionStatus = item.revision_status;
    if (item.invoice_status && !item.invoiceStatus) item.invoiceStatus = item.invoice_status;
    if (item.payment_status && !item.paymentStatus) item.paymentStatus = item.payment_status;
    if (item.created_at && !item.createdAt) item.createdAt = item.created_at;
    if (item.updated_at && !item.updatedAt) item.updatedAt = item.updated_at;
    if (item.issued_at && !item.issuedAt) item.issuedAt = item.issued_at;
    if (item.finalized_at && !item.finalizedAt) item.finalizedAt = item.finalized_at;
    if (item.received_at && !item.receivedAt) item.receivedAt = item.received_at;
    if (item.received_by && !item.receivedBy) item.receivedBy = item.received_by;
    if (item.received_by_name && !item.receivedByName) item.receivedByName = item.received_by_name;
    if (!item.receivedAt && item.receivedBy && item.createdAt) item.receivedAt = item.createdAt;
    if (item.payment_method && !item.paymentMethod) item.paymentMethod = item.payment_method;
    if (item.reference_no && !item.referenceNo) item.referenceNo = item.reference_no;
    if (item.settlement_id && !item.settlementId) item.settlementId = item.settlement_id;
    if (item.correlation_id && !item.correlationId) item.correlationId = item.correlation_id;
    if (item.cashier_id && !item.cashierId) item.cashierId = item.cashier_id;
    if (item.cashier_name && !item.cashierName) item.cashierName = item.cashier_name;
    if (item.settled_by && !item.settledBy) item.settledBy = item.settled_by;
    return item;
  }

  _headers(extra = {}) {
    const token = this.getToken();
    const headers = { 'Content-Type': 'application/json', ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  async _request(method, path, body = null) {
    if (!this.fetchImpl) throw new Error('FETCH_UNAVAILABLE');
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this._headers(),
      body: body != null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch (_) {}
    if (!res.ok) {
      const err = new Error(json.error || `LAN_HTTP_${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async _listAllPages(path, key, hasMoreKey = key) {
    const pageSize = 200;
    const rows = [];
    for (let page = 1; page <= 10000; page++) {
      const separator = path.includes('?') ? '&' : '?';
      const data = await this._request('GET', `${path}${separator}page=${page}&pageSize=${pageSize}`);
      const batch = Array.isArray(data[key]) ? data[key] : [];
      rows.push(...batch);
      if (!data.hasMore?.[hasMoreKey] && data.hasMore !== true) break;
      if (batch.length === 0) break;
    }
    return rows;
  }

  async getCollection(collection, tenantId = null) {
    try {
      const rows = await this.list(collection, tenantId);
      return { success: true, data: rows.map(r => this._normalizeRow(r)) };
    } catch (e) {
      return { success: false, error: e.message || 'LAN_READ_FAILED', data: null };
    }
  }

  async list(entityName, _tenantId = null) {
    const token = this.getToken();
    if (!token) return [];

    switch (entityName) {
      case 'tenants': {
        const data = await this._request('GET', '/api/tenant');
        return data.tenants || [];
      }
      case 'tax_configurations': {
        const data = await this._request('GET', '/api/tenant');
        return data.taxConfigurations || [];
      }
      case 'employees': {
        const data = await this._request('GET', '/api/staff');
        return data.employees || [];
      }
      case 'identities': {
        const data = await this._request('GET', '/api/staff');
        return data.identities || [];
      }
      case 'roles': {
        const data = await this._request('GET', '/api/staff');
        return data.roles || [];
      }
      case 'dining_areas': {
        const data = await this._request('GET', '/api/floor');
        return data.areas || [];
      }
      case 'tables_master': {
        const data = await this._request('GET', '/api/floor');
        return data.tables || [];
      }
      case 'table_sessions': return this._listAllPages('/api/floor', 'allSessions', 'allSessions');
      case 'kitchen_menu_items': return this._listAllPages('/api/menu/catalog', 'items', 'items');
      case 'inventory': {
        const data = await this._request('GET', '/api/inventory');
        return data.inventory || [];
      }
      case 'recipes': {
        const data = await this._request('GET', '/api/inventory');
        return data.recipes || [];
      }
      case 'recipe_ingredients': {
        const data = await this._request('GET', '/api/inventory');
        return data.recipeIngredients || [];
      }
      case 'stock_balances': {
        const data = await this._request('GET', '/api/inventory');
        return data.stockBalances || [];
      }
      case 'orders': return this._listAllPages('/api/orders', 'orders', 'orders');
      case 'tickets':
      case 'production_tickets': return this._listAllPages('/api/orders', 'tickets', 'tickets');
      case 'bill_revisions': return this._listAllPages('/api/orders', 'billRevisions', 'billRevisions');
      case 'payments': return this._listAllPages('/api/orders', 'payments', 'payments');
      case 'invoices': return this._listAllPages('/api/invoices', 'invoices', 'invoices');
      case 'cash_registers': {
        const data = await this._request('GET', '/api/registers');
        return data.cashRegisters || [];
      }
      case 'register_transactions': {
        const data = await this._request('GET', '/api/registers');
        return data.registerTransactions || [];
      }
      case 'session_audit_logs': {
        const data = await this._request('GET', '/api/session-audit-logs');
        return data.logs || [];
      }
      case 'sessions':
      case 'menu_catalog':
        return [];
      default: return this._listAllPages(`/api/collections/${encodeURIComponent(entityName)}`, 'items', 'items');
    }
  }

  async get(entityName, id, tenantId = null) {
    const res = await this.getCollection(entityName, tenantId);
    const rows = (res && res.success && Array.isArray(res.data)) ? res.data : [];
    return rows.find(r => r && (r.id === id || r.uuid === id || r.itemCode === id)) || null;
  }

  async getById(collection, id, tenantId = null) {
    return this.get(collection, id, tenantId);
  }

  async create(entityName, record = {}) {
    switch (entityName) {
      case 'sessions':
      case 'menu_catalog':
        return record;
      case 'identities': {
        const hash = record.pin_hash || record.pinHash;
        if (record.id && hash) this._pendingPinHashes.set(record.id, hash);
        return record;
      }
      case 'employees': {
        const identityId = record.identityId || record.identity_id;
        const pinHash = record.pinHash || record.pin_hash || (identityId ? this._pendingPinHashes.get(identityId) : null);
        const res = await this._request('POST', '/api/staff', {
          id: record.id,
          identityId,
          name: record.name,
          roleId: record.roleId || record.role_id,
          workspaceDefault: record.workspaceDefault || record.workspace_default,
          employeeCode: record.employeeCode || record.employee_code,
          status: record.status || 'ACTIVE',
          pin: record.pin,
          pinHash,
          data: record.data || {}
        });
        if (identityId) this._pendingPinHashes.delete(identityId);
        return this._normalizeRow(res.employee);
      }
      case 'table_sessions': {
        const res = await this._request('POST', '/api/sessions', {
          id: record.id || record.sessionId,
          tableId: record.tableId || record.table_id,
          guestCount: record.guestCount || record.guest_count || 2
        });
        return this._normalizeRow(res.session);
      }
      case 'orders': {
        const res = await this._request('POST', '/api/orders', {
          id: record.id || record.orderId,
          sessionId: record.sessionId || record.session_id,
          idempotencyKey: record.idempotencyKey || record.correlationId || record.id,
          items: record.items || []
        });
        return this._normalizeRow(res.order);
      }
      case 'bill_revisions': {
        const sid = record.sessionId || record.session_id;
        const res = await this._request('POST', `/api/sessions/${sid}/bill-revisions`, record);
        return this._normalizeRow(res.billRevision);
      }
      case 'invoices': {
        const res = await this._request('POST', '/api/invoices', record);
        return this._normalizeRow(res.invoice);
      }
      case 'payments': {
        const res = await this._request('POST', '/api/payments', record);
        return this._normalizeRow(res.payment);
      }
      case 'cash_registers': {
        const res = await this._request('POST', '/api/registers', record);
        return this._normalizeRow(res.register);
      }
      case 'register_transactions': {
        const res = await this._request('POST', '/api/register-transactions', record);
        return this._normalizeRow(res.transaction);
      }
      case 'session_audit_logs': {
        const res = await this._request('POST', '/api/session-audit-logs', record);
        return this._normalizeRow(res.log);
      }
      default: {
        const res = await this._request('POST', `/api/collections/${encodeURIComponent(entityName)}`, record);
        return this._normalizeRow(res.item || record);
      }
    }
  }

  async update(entityName, id, patch = {}) {
    if (entityName === 'sessions' || entityName === 'menu_catalog') {
      return { id, ...patch };
    }
    if (entityName === 'attendance' && !this.getToken()) {
      return { id, ...patch };
    }
    if (entityName === 'employees') {
      const res = await this._request('PATCH', `/api/staff/${id}`, patch);
      return this._normalizeRow(res.employee);
    }
    if (entityName === 'orders') {
      const res = await this._request('PATCH', `/api/orders/${id}`, patch);
      return this._normalizeRow(res.order);
    }
    if (entityName === 'tickets') {
      const res = await this._request('PATCH', `/api/tickets/${id}`, patch);
      return this._normalizeRow(res.ticket);
    }
    if (entityName === 'table_sessions') {
      const res = await this._request('PATCH', `/api/sessions/${id}`, patch);
      return this._normalizeRow(res.session);
    }
    if (entityName === 'bill_revisions') {
      const res = await this._request('PATCH', `/api/bill-revisions/${id}`, patch);
      return this._normalizeRow(res.billRevision);
    }
    if (entityName === 'invoices') {
      const res = await this._request('PATCH', `/api/invoices/${id}`, patch);
      return this._normalizeRow(res.invoice);
    }
    if (entityName === 'cash_registers') {
      const res = await this._request('PATCH', `/api/registers/${id}`, patch);
      return this._normalizeRow(res.register);
    }
    if (entityName === 'production_tickets' && patch.status) {
      const res = await this._request('POST', `/api/production/tickets/${id}/state`, {
        status: patch.status
      });
      return this._normalizeRow(res.ticket);
    }
    const res = await this._request('PATCH', `/api/collections/${encodeURIComponent(entityName)}/${encodeURIComponent(id)}`, patch);
    return this._normalizeRow(res.item || { id, ...patch });
  }

  async delete(entityName, id) {
    if (entityName === 'employees') {
      await this._request('DELETE', `/api/staff/${id}`);
      return { id, deleted: true };
    }
    await this._request('DELETE', `/api/collections/${encodeURIComponent(entityName)}/${encodeURIComponent(id)}`);
    return { id, deleted: true };
  }
}
