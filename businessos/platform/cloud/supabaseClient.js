/**
 * SupabaseClient REST API Cloud Adapter (PD-034 Configuration).
 *
 * Handles HTTP requests to Supabase REST endpoints.
 * Credentials come from the centralized runtime config (Stage 0); the
 * Authorization header reflects the active session JWT once a user logs in.
 */
import { runtimeConfig } from './runtimeConfig.js';

export class SupabaseClient {
  constructor(config = {}) {
    this.config = config;
  }

  get baseUrl() {
    return this.config.baseUrl || runtimeConfig.getRestUrl();
  }

  get anonKey() {
    return this.config.anonKey || runtimeConfig.getAnonKey();
  }

  setAccessToken(token) {
    runtimeConfig.setAccessToken(token);
  }

  getAccessToken() {
    return runtimeConfig.getAccessToken();
  }

  getHeaders() {
    return runtimeConfig.getAuthHeaders({
      'Content-Type': 'application/json',
      'Prefer': 'return=representation, resolution=merge-duplicates'
    });
  }

  _resolveSessionTenantId() {
    if (typeof sessionStorage !== 'undefined') {
      try {
        const s = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        if (s.tenantId) return s.tenantId;
      } catch (_) {}
    }
    return null;
  }

  getFilterKey(tableName, id) {
    if (tableName === 'tenants') return `tenant_id=eq.${id}`;
    if (tableName === 'inventory') {
      const s = String(id || '');
      if (s.startsWith('uuid-') || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
        return `uuid=eq.${s}`;
      }
      return `item_code=eq.${s}`;
    }
    if (tableName === 'suppliers') {
      return (typeof id === 'string' && id.startsWith('sup-')) ? `id=eq.${id}` : `supplier_code=eq.${id}`;
    }
    if (tableName === 'goods_receipt_notes' || tableName === 'goods_received_notes') {
      return (typeof id === 'string' && id.startsWith('grn-')) ? `id=eq.${id}` : `grn_number=eq.${id}`;
    }
    if (tableName === 'purchase_orders') {
      return (typeof id === 'string' && id.startsWith('po-')) ? `id=eq.${id}` : `po_number=eq.${id}`;
    }
    if (tableName === 'inventory_categories') {
      return (typeof id === 'string' && id.startsWith('cat-')) ? `id=eq.${id}` : `category_code=eq.${id}`;
    }
    if (tableName === 'product_families') {
      return (typeof id === 'string' && id.startsWith('pf-')) ? `id=eq.${id}` : `family_code=eq.${id}`;
    }
    if (tableName === 'kitchen_menu_items') {
      return (typeof id === 'string' && id.startsWith('menu-item-')) ? `id=eq.${id}` : `item_code=eq.${id}`;
    }
    if (tableName === 'recipes') {
      return (typeof id === 'string' && id.startsWith('rcp-')) ? `id=eq.${id}` : `recipe_code=eq.${id}`;
    }
    if (tableName === 'orders') {
      return (typeof id === 'string' && id.startsWith('ORD-')) ? `order_number=eq.${id}` : `id=eq.${id}`;
    }
    if (tableName === 'bill_revisions') {
      return (typeof id === 'string' && id.startsWith('BILL-')) ? `bill_number=eq.${id}` : `id=eq.${id}`;
    }
    if (tableName === 'invoices') {
      return (typeof id === 'string' && id.startsWith('inv_')) ? `id=eq.${id}` : `invoice_number=eq.${id}`;
    }
    if (tableName === 'stock_transfers') {
      return (typeof id === 'string' && id.startsWith('trf-')) ? `id=eq.${id}` : `transfer_number=eq.${id}`;
    }
    if (tableName === 'stock_issues') {
      return (typeof id === 'string' && id.startsWith('iss-')) ? `id=eq.${id}` : `issue_number=eq.${id}`;
    }
    if (tableName === 'stock_adjustments') {
      return (typeof id === 'string' && id.startsWith('adj-')) ? `id=eq.${id}` : `adjustment_number=eq.${id}`;
    }
    if (tableName === 'stock_counts') {
      return (typeof id === 'string' && id.startsWith('cnt-')) ? `id=eq.${id}` : `count_number=eq.${id}`;
    }
    if (tableName === 'stock_operations') {
      return (typeof id === 'string' && id.startsWith('op-')) ? `id=eq.${id}` : `operation_id=eq.${id}`;
    }
    if (tableName === 'stock_transactions') {
      return `id=eq.${id}`;
    }
    return `id=eq.${id}`;
  }

  async createRecord(tableName, record) {
    return this.upsertRecord(tableName, record);
  }

  async updateRecord(tableName, id, patch) {
    try {
      const filterKey = this.getFilterKey(tableName, id);
      const formatted = formatPatchForTable(tableName, patch);

      const resp = await fetch(`${this.baseUrl}/${tableName}?${filterKey}`, {
        method: 'PATCH',
        headers: this.getHeaders(),
        body: JSON.stringify(formatted)
      });

      if (!resp.ok) {
        const errText = await resp.text();
        console.warn(`[SupabaseClient] updateRecord failed for ${tableName}?${filterKey}: status=${resp.status}`, errText);
        return { success: false, status: resp.status, error: errText };
      }
      
      const data = await resp.json();
      if (Array.isArray(data) && data.length === 0) {
        // A PATCH that matched zero rows is never an INSERT. Replaying a
        // partial patch as a create can silently manufacture incomplete business
        // records and hide ordering/identity bugs. Keep it visible to the journal.
        return {
          success: false,
          status: 404,
          error: `No row matched UPDATE ${tableName} using ${filterKey}; refusing PATCH-to-INSERT fallback.`
        };
      }

      const resultData = Array.isArray(data) && data.length > 0 ? data[0] : patch;
      return { success: true, data: resultData };
    } catch (e) {
      console.warn(`[SupabaseClient] updateRecord caught error for ${tableName}:${id}`, e.message);
      return { success: false, status: e.status || e.statusCode || (/NO_PATCH_PROJECTION|EMPTY_PATCH_PROJECTION/.test(e.message || '') ? 400 : undefined), error: e.message };
    }
  }

  async upsertRecord(tableName, record) {
    try {
      const formatted = formatRecordForTable(tableName, { payload: record });
      const resp = await fetch(`${this.baseUrl}/${tableName}`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(formatted)
      });
      if (!resp.ok) {
        const errText = await resp.text();
        return { success: false, status: resp.status, error: errText };
      }
      const data = await resp.json();
      return { success: true, data: Array.isArray(data) ? data[0] : data };
    } catch (e) {
      return { success: false, status: e.status || e.statusCode || (/NO_RECORD_PROJECTION/.test(e.message || '') ? 400 : undefined), error: e.message };
    }
  }

  async deleteRecords(tableName, queryFilter) {
    try {
      const resp = await fetch(`${this.baseUrl}/${tableName}?${queryFilter}`, {
        method: 'DELETE',
        headers: this.getHeaders()
      });
      if (!resp.ok) {
        const errText = await resp.text();
        return { success: false, status: resp.status, error: errText };
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async fetchTableData(tableName) {
    try {
      const resp = await fetch(`${this.baseUrl}/${tableName}?select=*`, {
        method: 'GET',
        headers: this.getHeaders()
      });
      if (!resp.ok) return { success: false, status: resp.status };
      const data = await resp.json();
      return { success: true, data };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async rpc(fnName, params = {}) {
    try {
      const resp = await fetch(`${this.baseUrl}/rpc/${fnName}`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(params)
      });
      if (!resp.ok) {
        const errText = await resp.text();
        return { success: false, status: resp.status, error: errText };
      }
      const data = await resp.json();
      return { success: true, data };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }
}

/**
 * Collision-safe temporary id (Stage 1C).
 *
 * formatRecordForTable previously minted primary keys with Math.random(), so two
 * POS devices issuing concurrently could produce the same id. When the server
 * write path is enabled the authoritative PK comes from gen_random_uuid() in the
 * RPC; but for the offline / flag-off path we still need a unique local id here.
 * crypto.randomUUID() removes the collision risk while keeping the existing
 * prefix, because getFilterKey() branches on prefixes like 'inv_', 'ord-'.
 * Falls back to the old random string when crypto is unavailable.
 * @param {string} prefix preserved table-specific id prefix (e.g. 'inv_')
 * @param {number} len hex/char length of the random suffix
 */
function genTempId(prefix, len = 9) {
  const c = (typeof globalThis !== 'undefined') ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    return prefix + c.randomUUID().replace(/-/g, '').slice(0, len);
  }
  // Legacy fallback preserving the original base36 shape.
  let out = '';
  while (out.length < len) out += Math.random().toString(36).substring(2);
  return prefix + out.substring(0, len);
}

/**
 * Helper mapper to format exact PostgreSQL columns per table (PD-034).
 */
export function formatRecordForTable(entityName, job) {
  const p = job.payload || {};

  if (entityName === 'tenants') {
    return {
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      name: p.name || 'Anchor Bistro & Cafe',
      legal_name: p.legalName || 'Anchor Hospitality Pvt Ltd',
      admin_name: p.adminName || 'General Manager',
      // Phase 2: never persist a plaintext admin PIN. The admin authenticates via a
      // hashed `identities` row; the retired tenants.admin_pin column stays NULL.
      admin_pin: null,
      profile_version: p.profileVersion || 1,
      // Full snapshot for the read path, minus any plaintext credential so the
      // JSONB mirror can never leak the admin PIN either.
      data: (() => { const c = { ...p }; delete c.admin_pin; delete c.adminPin; delete c.pin; delete c.pinDisplay; return c; })()
    };
  }

  if (entityName === 'tables_master') {
    return {
      id: p.id || ('tbl-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || '',
      area_id: p.areaId || null,
      table_code: p.tableCode || 'T-01',
      seats: parseInt(p.seats) || 4,
      shape: p.shape || 'SQUARE',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'dining_areas') {
    return {
      id: p.id || ('area-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || '',
      area_code: p.areaCode || 'MH',
      area_name: p.areaName || 'Main Area',
      area_type: p.areaType || 'Indoor',
      status: p.status || 'OPEN',
      pricing_mode: p.pricingMode || p.pricing_mode || null,
      data: p
    };
  }

  if (entityName === 'inventory') {
    return {
      uuid: p.uuid || ('uuid-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || job.tenant_id || p.tenantId || p.tenant_id || '',
      item_code: p.itemCode || '',
      item_name: p.itemName || '',
      item_type: p.itemType || 'Raw Material',
      category_code: p.categoryCode || 'GENERAL',
      base_uom: p.baseUom || 'KG',
      opening_stock: parseFloat(p.openingStock) || 0,
      reorder_level: parseFloat(p.reorderLevel) || 0,
      unit_valuation: parseFloat(p.unitValuation) || 0,
      default_location_code: p.defaultLocationCode || 'LOC-MWH',
      default_supplier_code: p.defaultSupplierCode || 'SUP-001',
      version: p.version || 1,
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'suppliers') {
    return {
      id: p.id || ('sup-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || '',
      supplier_code: p.supplierCode || '',
      supplier_name: p.supplierName || '',
      primary_contact: p.primaryContact || '',
      phone: p.phone || '',
      email: p.email || '',
      gstin: p.gstin || '',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'employees') {
    return {
      id: p.id || ('emp-' + Math.random().toString(36).substring(2, 7)),
      identity_id: p.identityId || '',
      tenant_id: job.tenantId || p.tenantId || '',
      employee_code: p.employeeCode || '',
      name: p.name || '',
      role_id: p.roleId || 'role-waiter',
      workspace_default: p.workspaceDefault || 'waiter',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'storage_locations') {
    return {
      id: p.id || ('loc-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      location_code: p.locationCode || p.location_code || '',
      location_name: p.locationName || p.location_name || '',
      parent_location_code: p.parentLocationCode || p.parent_location_code || null,
      storage_type: p.locationType || p.location_type || p.storageType || p.storage_type || 'Store',
      data: p
    };
  }

  if (entityName === 'inventory_uoms') {
    return {
      id: p.id || ('uom-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      uom_code: p.uomCode || p.uom_code || '',
      uom_name: p.uomName || p.uom_name || '',
      uom_family: p.uomFamily || p.uom_family || null,
      is_base_unit: p.isBaseUnit !== undefined ? p.isBaseUnit : (p.is_base_unit !== undefined ? p.is_base_unit : true),
      conversion_factor: parseFloat(p.conversionFactor !== undefined ? p.conversionFactor : (p.conversion_factor || 1)) || 1,
      data: p
    };
  }

  if (entityName === 'inventory_categories' || entityName === 'categories') {
    const pfCode = p.productFamilyCode || p.product_family_code || p.productFamily || 'FAM-PRODUCE';
    const pfName = p.productFamilyName || p.product_family_name || pfCode;
    const catCode = p.categoryCode || p.category_code || '';
    const catName = p.categoryName || p.category_name || '';
    const catType = p.categoryType || p.category_type || 'OPERATIONAL';
    const statusVal = p.status || (p.active !== false ? 'ACTIVE' : 'INACTIVE');
    const uom = p.defaultUom || p.default_uom || p.defaultBaseUom || p.default_base_uom || 'KG';
    const desc = p.description || '';

    const payloadData = {
      id: p.id || p.uuid || ('cat-' + Math.random().toString(36).substring(2, 7)),
      tenantId: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      categoryCode: catCode,
      category_code: catCode,
      categoryName: catName,
      category_name: catName,
      productFamilyCode: pfCode,
      product_family_code: pfCode,
      productFamilyName: pfName,
      product_family_name: pfName,
      defaultUom: uom,
      default_uom: uom,
      description: desc,
      status: statusVal,
      ...(p.data || {})
    };

    return {
      id: p.id || p.uuid || payloadData.id,
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      category_code: catCode,
      category_name: catName,
      category_type: catType,
      data: payloadData
    };
  }

  if (entityName === 'product_families') {
    return {
      id: p.id || ('pf-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      family_code: p.familyCode || p.family_code || p.productFamilyCode || '',
      family_name: p.familyName || p.family_name || p.productFamilyName || '',
      description: p.description || '',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'supplier_catalog' || entityName === 'supplier_catalogue') {
    const priceVal = parseFloat(p.unitPrice !== undefined ? p.unitPrice : (p.unit_price || p.currentPrice || p.current_price || 0)) || 0;
    return {
      id: p.id || ('scat-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      supplier_code: p.supplierCode || p.supplier_code || '',
      item_code: p.itemCode || p.item_code || '',
      supplier_sku: p.supplierSku || p.supplier_sku || '',
      purchase_uom: p.purchaseUom || p.purchase_uom || 'KG',
      current_price: priceVal,
      last_purchase_price: parseFloat(p.lastPurchasePrice || p.last_purchase_price || priceVal) || priceVal,
      last_purchase_at: p.lastPurchaseAt || p.last_purchase_at || null,
      average_purchase_price: parseFloat(p.averagePurchasePrice || p.average_purchase_price || priceVal) || priceVal,
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'purchase_orders') {
    const formatted = {};
    if (p.id) formatted.id = p.id;
    if (job.tenantId || p.tenantId || p.tenant_id) formatted.tenant_id = job.tenantId || p.tenantId || p.tenant_id;
    if (p.poNumber || p.po_number) formatted.po_number = p.poNumber || p.po_number;
    if (p.supplierCode || p.supplier_code) formatted.supplier_code = p.supplierCode || p.supplier_code;
    if (p.supplierName || p.supplier_name) formatted.supplier_name = p.supplierName || p.supplier_name;
    if (p.status) formatted.status = p.status;
    const total = parseFloat(p.grandTotal || p.grand_total || p.totalAmount || p.total_amount) || 0;
    formatted.total_amount = total;
    formatted.data = p;
    return formatted;
  }

  if (entityName === 'goods_receipt_notes' || entityName === 'goods_received_notes') {
    const formatted = {};
    formatted.id = p.id || p.grnNumber || p.grn_number || ('grn-' + Math.random().toString(36).substring(2, 9));
    formatted.tenant_id = job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf';
    if (p.grnNumber || p.grn_number) formatted.grn_number = p.grnNumber || p.grn_number;
    if (p.poNumber || p.po_number) formatted.po_number = p.poNumber || p.po_number;
    if (p.supplierCode || p.supplier_code) formatted.supplier_code = p.supplierCode || p.supplier_code;
    formatted.status = p.status || p.grnStatus || 'POSTED';
    formatted.total_received_value = parseFloat(p.totalReceivedValue || p.total_received_value || p.totalAmount || p.total_amount || p.supplierInvoiceTotal || 0) || 0;
    formatted.data = p;
    return formatted;
  }

  if (entityName === 'supplier_invoices') {
    return {
      id: p.id || p.supplierInvoiceId || ('sinv-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      invoice_number: p.supplierInvoiceNumber || p.invoice_number || p.invoiceNumber || '',
      supplier_code: p.supplierCode || p.supplier_code || '',
      supplier_name: p.supplierName || p.supplier_name || '',
      po_number: p.poNumber || p.po_number || null,
      invoice_date: p.invoiceDate || p.invoice_date || new Date().toISOString().split('T')[0],
      due_date: p.dueDate || p.due_date || null,
      subtotal: parseFloat(p.subtotal) || 0,
      tax_amount: parseFloat(p.taxAmount || p.tax_amount) || 0,
      grand_total: parseFloat(p.grandTotal || p.grand_total) || 0,
      status: p.status || 'SUBMITTED',
      match_status: p.matchStatus || p.match_status || 'PENDING',
      data: p
    };
  }

  if (entityName === 'supplier_payments') {
    return {
      id: p.id || ('spay-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      payment_number: p.paymentNumber || p.payment_number || ('PAY-AP-' + Math.floor(1000 + Math.random() * 9000)),
      supplier_invoice_id: p.supplierInvoiceId || p.supplier_invoice_id || '',
      invoice_number: p.supplierInvoiceNumber || p.invoice_number || '',
      supplier_code: p.supplierCode || p.supplier_code || '',
      supplier_name: p.supplierName || p.supplier_name || '',
      amount: parseFloat(p.amount) || 0,
      payment_method: p.paymentMethod || p.payment_method || 'BANK_TRANSFER',
      reference_utr: p.referenceUtr || p.reference_utr || 'N/A',
      payment_date: p.paymentDate || p.payment_date || new Date().toISOString(),
      paid_by: p.paidBy || p.paid_by || 'Finance Manager',
      status: p.status || 'DISBURSED',
      data: p
    };
  }

  if (entityName === 'inventory_requests' || entityName === 'stock_requisitions') {
    return {
      id: p.id || ('req-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      request_number: p.requestNumber || p.request_number || p.reqCode || p.id || '',
      department: p.department || p.requestedBy || 'Kitchen Production',
      status: p.status || 'PENDING',
      data: p
    };
  }

  if (entityName === 'inventory_requests' || entityName === 'stock_requisitions') {
    return {
      id: p.id || p.requestNumber || p.request_number || ('ireq-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      request_number: p.requestNumber || p.request_number || '',
      department: p.department || '',
      status: p.status || 'PENDING',
      data: p
    };
  }

  if (entityName === 'stock_balances') {
    const rawData = p.data || p;
    const sanitizedData = (rawData && rawData.data && typeof rawData.data === 'object') ? { ...rawData.data, ...rawData } : { ...rawData };
    delete sanitizedData.data;
    const qty = parseFloat(p.quantity) || 0;
    const val = parseFloat(p.valuation) || 0;
    sanitizedData.quantity = qty;
    sanitizedData.valuation = val;

    return {
      id: p.id || ('sb-' + Math.random().toString(36).substring(2, 7)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      item_code: p.itemCode || p.item_code || '',
      location_code: p.locationCode || p.location_code || '',
      quantity: qty,
      unit_cost: parseFloat(p.unitCost || p.unit_cost) || 0,
      valuation: val,
      data: sanitizedData
    };
  }

  if (entityName === 'stock_transfers') {
    return {
      id: p.id || ('trf-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      transfer_number: p.transferNumber || p.transfer_number || p.transferNo || p.transfer_no || ('TRF-' + Date.now()),
      from_location_code: p.fromLocationCode || p.from_location_code || '',
      to_location_code: p.toLocationCode || p.to_location_code || '',
      status: p.status || 'COMPLETED',
      data: p
    };
  }

  if (entityName === 'stock_issues') {
    return {
      id: p.id || ('iss-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      issue_number: p.issueNumber || p.issue_number || p.issueNo || p.issue_no || ('ISS-' + Date.now()),
      location_code: p.locationCode || p.location_code || '',
      department: p.department || 'Kitchen',
      status: p.status || 'POSTED',
      data: p
    };
  }

  if (entityName === 'stock_adjustments') {
    return {
      id: p.id || ('adj-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      adjustment_number: p.adjustmentNumber || p.adjustment_number || p.adjustmentNo || p.adjustment_no || ('ADJ-' + Date.now()),
      location_code: p.locationCode || p.location_code || '',
      reason: p.reason || p.reasonCode || p.reason_code || 'AUDIT_VARIANCE',
      status: p.status || 'POSTED',
      data: p
    };
  }

  if (entityName === 'stock_counts') {
    return {
      id: p.id || ('cnt-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      count_number: p.countNumber || p.count_number || p.countNo || p.count_no || ('CNT-' + Date.now()),
      location_code: p.locationCode || p.location_code || '',
      status: p.status || 'COMPLETED',
      data: p
    };
  }

  if (entityName === 'stock_operations') {
    return {
      id: p.id || ('op-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      operation_id: p.operationId || p.operation_id || ('OP-' + Date.now()),
      operation_type: p.operationType || p.operation_type || 'SALE_CONSUMPTION',
      status: p.status || 'COMPLETED',
      reference_type: p.referenceType || p.reference_type || 'KOT_LINE',
      reference_id: p.referenceId || p.reference_id || '',
      reference_line_id: p.referenceLineId || p.reference_line_id || null,
      recipe_id: p.recipeId || p.recipe_id || null,
      recipe_version: p.recipeVersion || p.recipe_version || 'v1.0',
      occurred_at: p.occurredAt || p.occurred_at || new Date().toISOString(),
      performed_by: p.performedBy || p.performed_by || 'System',
      metadata: p.metadata || {},
      created_at: p.createdAt || p.created_at || new Date().toISOString()
    };
  }

  if (entityName === 'stock_transactions') {
    return {
      id: p.id || ('txn-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      operation_id: p.operationId || p.operation_id || '',
      transaction_type: p.transactionType || p.transaction_type || 'SALE_CONSUMPTION',
      status: p.status || 'POSTED',
      reference_type: p.referenceType || p.reference_type || 'KOT_LINE',
      reference_id: p.referenceId || p.reference_id || '',
      reference_line_id: p.referenceLineId || p.reference_line_id || null,
      recipe_id: p.recipeId || p.recipe_id || null,
      recipe_version: p.recipeVersion || p.recipe_version || 'v1.0',
      reversal_of_operation_id: p.reversalOfOperationId || p.reversal_of_operation_id || null,
      reversal_reason: p.reversalReason || p.reversal_reason || null,
      item_code: p.itemCode || p.item_code || '',
      item_name: p.itemName || p.item_name || '',
      location_code: p.locationCode || p.location_code || '',
      quantity: parseFloat(p.quantity) || 0,
      uom: p.uom || 'KG',
      unit_cost: parseFloat(p.unitCost || p.unit_cost) || 0,
      total_cost: parseFloat(p.totalCost || p.total_cost) || 0,
      performed_by: p.performedBy || p.performed_by || 'System',
      correlation_id: p.correlationId || p.correlation_id || null,
      notes: p.notes || null,
      data: p.data || p,
      occurred_at: p.occurredAt || p.occurred_at || new Date().toISOString(),
      created_at: p.createdAt || p.created_at || new Date().toISOString()
    };
  }

  if (entityName === 'kitchen_menu_items') {
    return {
      id: p.id || ('menu-item-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      item_code: p.itemCode || p.item_code || '',
      item_name: p.itemName || p.item_name || '',
      category: p.category || 'GENERAL',
      description: p.description || '',
      selling_price: parseFloat(p.sellingPrice || p.selling_price) || 0,
      selling_price_ac: p.sellingPriceAC === undefined ? (p.selling_price_ac ?? null) : (p.sellingPriceAC === null || p.sellingPriceAC === '' ? null : parseFloat(p.sellingPriceAC)),
      selling_price_non_ac: p.sellingPriceNonAC === undefined ? (p.selling_price_non_ac ?? null) : (p.sellingPriceNonAC === null || p.sellingPriceNonAC === '' ? null : parseFloat(p.sellingPriceNonAC)),
      tax_profile: p.taxProfile || p.tax_profile || 'GST_5',
      dietary_type: p.dietaryType || p.dietary_type || 'VEG',
      portion_size: p.portionSize || p.portion_size || '1 Portion',
      availability_status: p.availabilityStatus || p.availability_status || 'AVAILABLE',
      lifecycle_status: p.lifecycleStatus || p.lifecycle_status || 'ACTIVE',
      recipe_id: p.recipeId || p.recipe_id || null,
      routing: p.routing || 'KITCHEN_LINE',
      recipe_notes: p.recipeNotes || p.recipe_notes || '',
      spiciness_level: p.spicinessLevel || p.spiciness_level || 'MEDIUM',
      region: p.region || '',
      data: p
    };
  }

  if (entityName === 'recipes') {
    return {
      id: p.id || ('rcp-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      recipe_code: p.recipeCode || p.recipe_code || '',
      recipe_name: p.recipeName || p.recipe_name || '',
      menu_item_id: p.menuItemId || p.menu_item_id || null,
      version: p.version || 'v1.0',
      status: p.status || 'DRAFT',
      yield_quantity: parseFloat(p.yieldQuantity || p.yield_quantity) || 1,
      yield_uom: p.yieldUom || p.yield_uom || 'PORTION',
      portion_count: parseInt(p.portionCount || p.portion_count) || 1,
      prep_time_minutes: parseInt(p.prepTimeMinutes || p.prep_time_minutes) || 15,
      cook_time_minutes: parseInt(p.cookTimeMinutes || p.cook_time_minutes) || 15,
      total_cost: parseFloat(p.totalCost || p.total_cost) || 0,
      cost_per_portion: parseFloat(p.costPerPortion || p.cost_per_portion) || 0,
      cost_snapshot_at_approval: p.costSnapshotAtApproval || p.cost_snapshot_at_approval || null,
      data: {
        ...p,
        variantId: p.variantId || p.variant_id || null,
        variantName: p.variantName || p.variant_name || null,
        ingredients: p.ingredients || [],
        status: p.status || 'DRAFT'
      }
    };
  }

  if (entityName === 'recipe_ingredients') {
    return {
      id: p.id || ('ri-' + Math.random().toString(36).substring(2, 9)),
      recipe_id: p.recipeId || p.recipe_id || '',
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || '',
      inventory_item_code: p.inventoryItemCode || p.inventory_item_code || '',
      inventory_item_name: p.inventoryItemName || p.inventory_item_name || '',
      item_type: p.itemType || p.item_type || 'RAW_MATERIAL',
      quantity: parseFloat(p.quantity) || 0,
      uom: p.uom || p.baseUom || p.base_uom || 'KG',
      unit_cost_snapshot: parseFloat(p.unitCostSnapshot || p.unitCost || p.unit_cost_snapshot || p.unit_cost) || 0,
      line_cost: parseFloat(p.lineCost || p.line_cost) || 0,
      recipe_wastage_percent: parseFloat(p.recipeWastagePercent || p.recipe_wastage_percent || p.wastage_percent) || 0,
      data: p
    };
  }

  if (entityName === 'orders') {
    const rawData = p.data || p;
    const sId = p.sessionId || p.session_id || rawData?.sessionId || rawData?.session_id;
    const orderData = {
      ...(rawData || {}),
      sessionId: sId,
      session_id: sId,
      tableNumber: p.tableNumber || p.table_number || rawData?.tableNumber,
      table_number: p.tableNumber || p.table_number || rawData?.table_number,
      tableCode: p.tableCode || p.table_code || rawData?.tableCode,
      table_code: p.tableCode || p.table_code || rawData?.table_code,
      tableId: p.tableId || p.table_id || p.tableCode || p.table_code,
      table_id: p.tableId || p.table_id || p.tableCode || p.table_code,
      waiterId: p.waiterId || p.waiter_id || rawData?.waiterId,
      orderNumber: p.orderNumber || p.order_number || rawData?.orderNumber,
      order_number: p.orderNumber || p.order_number || rawData?.order_number,
      items: Array.isArray(p.items) ? p.items : (rawData?.items || []),
      tickets: Array.isArray(p.tickets) ? p.tickets : (rawData?.tickets || []),
      status: p.status || p.orderStatus || rawData?.status || 'CONFIRMED'
    };
    return {
      id: p.id || p.orderId || genTempId('ord-'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      order_number: p.orderNumber || p.order_number || ('ORD-' + Math.floor(1000 + Math.random() * 9000)),
      table_id: p.tableId || p.table_id || p.tableCode || p.table_code || null,
      waiter_id: p.waiterId || p.waiter_id || null,
      status: p.status || p.orderStatus || 'CONFIRMED',
      total_amount: parseFloat(p.totalAmount || p.total_amount || p.subtotal) || 0,
      items: Array.isArray(p.items) ? p.items : (p.data?.items || []),
      data: orderData
    };
  }

  if (entityName === 'table_sessions') {
    return {
      id: p.id || p.sessionId || genTempId('sess_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      table_number: p.tableNumber ? parseInt(p.tableNumber) : (p.table_number ? parseInt(p.table_number) : null),
      table_code: p.tableCode || p.table_code || (p.tableNumber ? `T-${String(p.tableNumber).padStart(2, '0')}` : null),
      status: p.status || 'GUESTS_SEATED',
      bill_status: p.billStatus || p.bill_status || 'UNBILLED',
      data: p
    };
  }

  if (entityName === 'bill_revisions') {
    return {
      id: p.id || p.revisionId || genTempId('rev_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      session_id: p.sessionId || p.session_id || '',
      bill_number: p.billNumber || p.bill_number || `BILL-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      revision_number: parseInt(p.revisionNumber || p.revision_number) || 1,
      grand_total: parseFloat(p.grandTotal || p.grand_total || p.subtotal) || 0,
      revision_status: p.revisionStatus || p.revision_status || p.status || 'GENERATED',
      data: p
    };
  }

  if (entityName === 'invoices') {
    return {
      id: p.id || genTempId('inv_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      session_id: p.sessionId || p.session_id || '',
      invoice_number: p.invoiceNumber || p.invoice_number || '',
      bill_number: p.billNumber || p.bill_number || '',
      grand_total: parseFloat(p.grandTotal || p.grand_total) || 0,
      status: p.status || 'ISSUED',
      data: p
    };
  }

  if (entityName === 'invoice_corrections') {
    return {
      id: p.id || genTempId('icn_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      session_id: p.sessionId || p.session_id || '',
      invoice_numbers: Array.isArray(p.invoiceNumbers) ? p.invoiceNumbers : (Array.isArray(p.invoice_numbers) ? p.invoice_numbers : []),
      correction_status: p.status || p.correctionStatus || p.correction_status || 'RECORDED',
      data: p
    };
  }

  if (entityName === 'payments') {
    return {
      id: p.id || p.paymentId || ('PAY-2026-' + Math.floor(1000 + Math.random() * 9000)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      session_id: p.sessionId || p.session_id || '',
      bill_number: p.billNumber || p.bill_number || '',
      invoice_number: p.invoiceNumber || p.invoice_number || '',
      amount: parseFloat(p.amount || p.grandTotal) || 0,
      payment_method: (p.paymentMethod || p.payment_method || 'CASH').toUpperCase(),
      status: p.status || 'SETTLED',
      data: p
    };
  }

  if (entityName === 'session_audit_logs') {
    return {
      id: p.id || ('audit_' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      session_id: p.sessionId || p.session_id || '',
      event_type: p.eventType || p.event_type || 'GENERAL_EVENT',
      data: p
    };
  }

  if (entityName === 'identities') {
    const rawPin = p.pin || p.pinDisplay || p.pin_hash || p.pinHash || '444444';
    return {
      id: p.id || ('id-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      pin_hash: p.pin_hash || p.pinHash || rawPin,
      status: p.status || 'ACTIVE'
    };
  }

  if (entityName === 'employees') {
    return {
      id: p.id || ('emp-' + Math.random().toString(36).substring(2, 9)),
      identity_id: p.identityId || p.identity_id || null,
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      employee_code: p.employeeCode || p.employee_code || p.id || '',
      name: p.name || p.employeeName || 'Staff Member',
      role_id: p.roleId || p.role_id || 'role-waiter',
      workspace_default: p.workspaceDefault || p.workspace_default || 'waiter',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  // Commercial waivers are append-only settlement records, never invoice or tax adjustments.
  // Keep the normalized columns queryable while retaining the complete application
  // record in JSONB so the read adapter can round-trip camelCase fields.
  if (entityName === 'commercial_waivers') {
    const snapshot = p.data && typeof p.data === 'object' ? { ...p.data, ...p } : p;
    return {
      id: p.id || p.waiverId || p.waiver_id,
      tenant_id: job.tenantId || p.tenant_id || p.tenantId || 'tenant_h0qc7wf',
      session_id: p.session_id || p.sessionId || null,
      bill_number: p.bill_number || p.billNumber || null,
      invoice_numbers: Array.isArray(p.invoice_numbers) ? p.invoice_numbers
        : (Array.isArray(p.invoiceNumbers) ? p.invoiceNumbers : []),
      amount: Number(p.amount),
      reason: String(p.reason || '').trim(),
      cashier_id: p.cashier_id || p.cashierId || null,
      cashier_name: p.cashier_name || p.cashierName || null,
      waiver_status: p.waiver_status || p.status || 'RECORDED',
      data: snapshot,
      created_at: p.created_at || p.createdAt || new Date().toISOString()
    };
  }

  if (entityName === 'tax_configurations') {
    return {
      id: p.id || ('taxcfg-' + (job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf')),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      data: p
    };
  }

  if (entityName === 'tax_audit_log') {
    return {
      id: p.id || ('taxaudit-' + Math.random().toString(36).substring(2, 9)),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      actor: p.actor || null,
      action: p.changeSummary || null,
      data: p
    };
  }

  if (entityName === 'cancellation_requests') {
    return {
      id: p.id || genTempId('cxl_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      session_id: p.sessionId || p.session_id || '',
      order_id: p.orderId || p.order_id || '',
      order_line_id: p.orderLineId || p.order_line_id || '',
      ticket_id: p.ticketId || p.ticket_id || null,
      station: p.station || 'KITCHEN',
      item_code: p.itemCode || p.item_code || '',
      item_name: p.itemName || p.item_name || '',
      quantity: parseFloat(p.quantity) || 0,
      status: p.status || 'REQUESTED',
      reason_code: p.reasonCode || p.reason_code || null,
      decided_by: p.decidedBy || p.decided_by || null,
      decided_at: p.decidedAt || p.decided_at || null,
      data: p
    };
  }

  if (entityName === 'prepared_item_holds') {
    return {
      id: p.id || genTempId('hold_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      source_session_id: p.sourceSessionId || p.source_session_id || '',
      source_order_id: p.sourceOrderId || p.source_order_id || '',
      source_order_line_id: p.sourceOrderLineId || p.source_order_line_id || '',
      source_ticket_id: p.sourceTicketId || p.source_ticket_id || null,
      source_request_id: p.sourceRequestId || p.source_request_id || null,
      station: p.station || 'KITCHEN',
      item_code: p.itemCode || p.item_code || '',
      item_name: p.itemName || p.item_name || '',
      quantity: parseFloat(p.quantity) || 0,
      status: p.status || 'HELD',
      consumed_cost: parseFloat(p.consumedCost || p.consumed_cost) || 0,
      waste_amount: parseFloat(p.wasteAmount || p.waste_amount) || 0,
      hold_created_at: p.holdCreatedAt || p.hold_created_at || new Date().toISOString(),
      hold_expires_at: p.holdExpiresAt || p.hold_expires_at || null,
      lineage: p.lineage || null,
      data: p
    };
  }

  if (entityName === 'disposition_policies') {
    return {
      id: p.id || genTempId('dp_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      station: p.station || 'DEFAULT',
      category_code: p.categoryCode || p.category_code || null,
      item_code: p.itemCode || p.item_code || null,
      allow_hold: p.allowHold !== undefined ? p.allowHold !== false : (p.allow_hold !== false),
      hold_minutes: parseInt(p.holdMinutes || p.hold_minutes) || 0,
      default_disposition: p.defaultDisposition || p.default_disposition || 'HOLD',
      decide_by: p.decideBy || p.decide_by || 'STATION',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'retail_products') {
    return {
      id: p.id || genTempId('rp_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      product_code: p.productCode || p.product_code || '',
      item_code: p.itemCode || p.item_code || '',
      name: p.name || p.productName || '',
      brand: p.brand || '',
      mrp: parseFloat(p.mrp) || 0,
      selling_price: parseFloat(p.sellingPrice || p.selling_price) || 0,
      tax_category: p.taxCategory || p.tax_category || '',
      barcode: p.barcode || '',
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'retail_categories') {
    return {
      id: p.id || genTempId('rc_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      code: p.code || p.categoryCode || '',
      name: p.name || '',
      parent_code: p.parentCode || p.parent_code || null,
      sort_order: parseInt(p.sortOrder != null ? p.sortOrder : p.sort_order) || 0,
      status: p.status || 'ACTIVE',
      data: p
    };
  }

  if (entityName === 'retail_sales') {
    return {
      id: p.id || genTempId('rs_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      sale_number: p.saleNumber || p.sale_number || '',
      business_unit: p.businessUnit || p.business_unit || 'RETAIL',
      register_id: p.registerId || p.register_id || '',
      status: p.status || 'CONFIRMED',
      invoice_number: p.invoiceNumber || p.invoice_number || '',
      settlement_id: p.settlementId || p.settlement_id || '',
      correlation_id: p.correlationId || p.correlation_id || '',
      grand_total: parseFloat(p.grandTotal || p.grand_total) || 0,
      customer_name: p.customerName || p.customer_name || '',
      operator_name: p.operatorName || p.operator_name || '',
      occurred_at: p.occurredAt || p.occurred_at || new Date().toISOString(),
      data: p
    };
  }

  if (entityName === 'cash_registers') {
    return {
      id: p.id || genTempId('cr_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      register_id: p.registerId || p.register_id || '',
      business_unit: p.businessUnit || p.business_unit || 'RETAIL',
      status: p.status || 'OPEN',
      operator_name: p.operatorName || p.operator_name || '',
      opening_balance: parseFloat(p.openingBalance || p.opening_balance) || 0,
      cash_in: parseFloat(p.cashIn || p.cash_in) || 0,
      cash_out: parseFloat(p.cashOut || p.cash_out) || 0,
      refunds: parseFloat(p.refunds) || 0,
      expected_closing: parseFloat(p.expectedClosing || p.expected_closing) || 0,
      physical_closing: parseFloat(p.physicalClosing || p.physical_closing) || 0,
      data: p
    };
  }

  if (entityName === 'register_transactions') {
    return {
      id: p.id || genTempId('rt_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      register_id: p.registerId || p.register_id || '',
      business_unit: p.businessUnit || p.business_unit || 'RETAIL',
      transaction_type: p.transactionType || p.transaction_type || 'SALE',
      payment_method: p.paymentMethod || p.payment_method || '',
      amount: parseFloat(p.amount) || 0,
      reference_type: p.referenceType || p.reference_type || '',
      reference_id: p.referenceId || p.reference_id || '',
      correlation_id: p.correlationId || p.correlation_id || '',
      performed_by: p.performedBy || p.performed_by || '',
      occurred_at: p.occurredAt || p.occurred_at || new Date().toISOString(),
      data: p
    };
  }

  if (entityName === 'shift_registers') {
    return {
      id: p.id || genTempId('shift_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      status: p.status || 'OPEN',
      register_code: p.registerCode || p.register_code || '',
      device_id: p.deviceId || p.device_id || '',
      opened_by: p.openedBy || p.opened_by || '',
      opened_at: p.openedAt || p.opened_at || null,
      counted_at: p.countedAt || p.counted_at || null,
      closed_by: p.closedBy || p.closed_by || null,
      closed_at: p.closedAt || p.closed_at || null,
      data: p
    };
  }

  if (entityName === 'production_batches') {
    return {
      id: p.id || genTempId('batch_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      batch_number: p.batchNumber || p.batch_number || p.id || '',
      recipe_id: p.recipeId || p.recipe_id || null,
      station: p.station || '',
      status: p.status || 'PLANNED',
      planned_portions: parseInt(p.plannedPortions || p.planned_portions) || 0,
      actual_portions_produced: parseInt(p.actualPortionsProduced || p.actual_portions_produced) || 0,
      planned_by: p.plannedBy || p.planned_by || '',
      completed_by: p.completedBy || p.completed_by || null,
      completed_at: p.completedAt || p.completed_at || null,
      data: p
    };
  }

  if (entityName === 'tax_configurations') {
    const snapshot = p.data && typeof p.data === 'object' ? p.data : p;
    return {
      id: p.id || snapshot.id || ('taxcfg-' + (job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf')),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || snapshot.tenantId || snapshot.tenant_id || 'tenant_h0qc7wf',
      data: snapshot,
      updated_at: p.updatedAt || p.updated_at || snapshot.updatedAt || new Date().toISOString()
    };
  }

  if (entityName === 'tax_audit_log') {
    return {
      id: p.id || ('taxaudit-' + Date.now()),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      actor: p.actor || 'System',
      action: p.action || 'TAX_CONFIGURATION_UPDATED',
      data: p.data || p,
      created_at: p.timestamp || p.createdAt || new Date().toISOString()
    };
  }

  // ---- Phase 4 cloud-backed tables (attendance, system_config, devices, roles) ----
  // These engines write both snake_case physical columns and camelCase conveniences,
  // but the tables only expose the snake columns + a `data` JSONB. Project to the real
  // columns (dropping the camel extras) and keep the whole object in `data`; the read
  // path re-merges `{...row.data, ...row}` so the camel fields survive the round-trip.
  if (entityName === 'attendance') {
    return {
      id: p.id,
      tenant_id: job.tenantId || p.tenant_id || p.tenantId || 'tenant_h0qc7wf',
      employee_id: p.employee_id || p.employeeId || null,
      employee_name: p.employee_name || p.employeeName || null,
      workspace: p.workspace || null,
      device_id: p.device_id || p.deviceId || null,
      clock_in_time: p.clock_in_time || p.clockInTime || null,
      clock_out_time: p.clock_out_time || p.clockOutTime || null,
      duration_ms: (p.duration_ms !== undefined ? p.duration_ms : p.durationMs) || null,
      status: p.status || 'ACTIVE_SHIFT',
      data: p
    };
  }

  if (entityName === 'system_config') {
    return {
      id: p.id,
      tenant_id: job.tenantId || p.tenant_id || p.tenantId || 'tenant_h0qc7wf',
      section: p.section || null,
      data: (p.data && p.data.values) ? p.data : { values: p.values || {} },
      updated_at: new Date().toISOString()
    };
  }

  if (entityName === 'devices') {
    return {
      id: p.id,
      tenant_id: job.tenantId || p.tenant_id || p.tenantId || 'tenant_h0qc7wf',
      device_name: p.device_name || p.name || null,
      device_type: p.device_type || p.deviceProfile || 'POS_TERMINAL',
      ip_address: p.ip_address || p.ip || null,
      status: p.status || 'ONLINE',
      data: p
    };
  }

  if (entityName === 'roles') {
    return {
      id: p.id,
      name: p.name || null,
      workspace: p.workspace || null,
      tenant_scoped: p.tenant_scoped !== undefined ? p.tenant_scoped : (p.tenantScoped !== undefined ? p.tenantScoped : true),
      permissions: p.permissions || [],
      data: p
    };
  }

  if (entityName === 'offers') {
    return {
      id: p.id || genTempId('offer_'),
      tenant_id: job.tenantId || p.tenantId || p.tenant_id || 'tenant_h0qc7wf',
      code: p.code || null,
      name: p.name || '',
      offer_type: p.type || p.offerType || p.offer_type || 'PERCENT',
      status: p.status || 'ACTIVE',
      priority: parseInt(p.priority, 10) || 0,
      data: p,
      created_at: p.createdAt || p.created_at || new Date().toISOString(),
      updated_at: p.updatedAt || p.updated_at || new Date().toISOString()
    };
  }

  throw new Error(`NO_RECORD_PROJECTION_FOR_ENTITY:${entityName}`);
}

/**
 * Helper mapper to format PATCH payloads (only present fields) per table.
 */
export function formatPatchForTable(entityName, patch) {
  if (!patch || typeof patch !== 'object') return {};
  
  const p = patch.payload || patch;
  const result = {};

  if (p.data !== undefined) result.data = p.data;

  const copyIfPresent = (patchKey, tableCol, transform = (v) => v) => {
    if (p[patchKey] !== undefined) {
      result[tableCol] = transform(p[patchKey]);
    } else if (p[tableCol] !== undefined) {
      result[tableCol] = transform(p[tableCol]);
    }
  };

  if (entityName === 'tax_configurations') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('updatedAt', 'updated_at');
    return result;
  } else if (entityName === 'tax_audit_log') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('actor', 'actor');
    copyIfPresent('action', 'action');
    copyIfPresent('createdAt', 'created_at');
    return result;
  }

  if (entityName === 'offers') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('code', 'code');
    copyIfPresent('name', 'name');
    if (p.type !== undefined) result.offer_type = String(p.type);
    else if (p.offerType !== undefined) result.offer_type = String(p.offerType);
    else copyIfPresent('offer_type', 'offer_type');
    copyIfPresent('status', 'status');
    copyIfPresent('priority', 'priority', v => parseInt(v, 10) || 0);
    copyIfPresent('createdAt', 'created_at');
    copyIfPresent('updatedAt', 'updated_at');
    return result;
  }

  if (entityName === 'inventory') {
    copyIfPresent('uuid', 'uuid');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('itemName', 'item_name');
    copyIfPresent('itemType', 'item_type');
    copyIfPresent('categoryCode', 'category_code');
    copyIfPresent('baseUom', 'base_uom');
    copyIfPresent('openingStock', 'opening_stock', v => parseFloat(v) || 0);
    copyIfPresent('reorderLevel', 'reorder_level', v => parseFloat(v) || 0);
    copyIfPresent('unitValuation', 'unit_valuation', v => parseFloat(v) || 0);
    copyIfPresent('defaultLocationCode', 'default_location_code');
    copyIfPresent('defaultSupplierCode', 'default_supplier_code');
    copyIfPresent('version', 'version', v => parseInt(v) || 1);
    copyIfPresent('active', 'status', v => (v === false ? 'INACTIVE' : (v === true ? 'ACTIVE' : v)));
    copyIfPresent('status', 'status');
  } else if (entityName === 'tenants') {
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('name', 'name');
    copyIfPresent('legalName', 'legal_name');
    copyIfPresent('adminName', 'admin_name');
    copyIfPresent('adminPin', 'admin_pin');
    copyIfPresent('profileVersion', 'profile_version');

    // Tenant profile sections are stored in the JSONB snapshot. The Admin
    // workspace sends section objects at the top level, so merge those changed
    // sections into data instead of re-writing the stale data object unchanged.
    const profileSections = [
      'identity', 'contact', 'address', 'compliance', 'regional',
      'branding', 'preferences', 'billing', 'receipts'
    ];
    const profileData = { ...(p.data && typeof p.data === 'object' ? p.data : {}) };
    for (const key of profileSections) {
      if (p[key] !== undefined) profileData[key] = p[key];
    }
    if (p.name !== undefined) profileData.name = p.name;
    if (p.legalName !== undefined) profileData.legalName = p.legalName;
    if (p.profileVersion !== undefined) profileData.profileVersion = p.profileVersion;
    if (p.lastUpdated !== undefined) profileData.lastUpdated = p.lastUpdated;
    delete profileData.data;
    delete profileData.admin_pin;
    delete profileData.adminPin;
    delete profileData.pin;
    delete profileData.pinDisplay;
    result.data = profileData;
  } else if (entityName === 'suppliers') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('supplierCode', 'supplier_code');
    copyIfPresent('supplierName', 'supplier_name');
    copyIfPresent('primaryContact', 'primary_contact');
    copyIfPresent('phone', 'phone');
    copyIfPresent('email', 'email');
    copyIfPresent('gstin', 'gstin');
    copyIfPresent('status', 'status');
  } else if (entityName === 'purchase_orders') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('poNumber', 'po_number');
    copyIfPresent('supplierCode', 'supplier_code');
    copyIfPresent('supplierName', 'supplier_name');
    copyIfPresent('status', 'status');
    copyIfPresent('grandTotal', 'total_amount', v => parseFloat(v) || 0);
    copyIfPresent('totalAmount', 'total_amount', v => parseFloat(v) || 0);
  } else if (entityName === 'goods_receipt_notes' || entityName === 'goods_received_notes') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('grnNumber', 'grn_number');
    copyIfPresent('poNumber', 'po_number');
    copyIfPresent('supplierCode', 'supplier_code');
    copyIfPresent('status', 'status');
    copyIfPresent('totalReceivedValue', 'total_received_value', v => parseFloat(v) || 0);
  } else if (entityName === 'kitchen_menu_items') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('itemName', 'item_name');
    copyIfPresent('category', 'category');
    copyIfPresent('description', 'description');
    copyIfPresent('sellingPrice', 'selling_price', v => parseFloat(v) || 0);
    copyIfPresent('sellingPriceAC', 'selling_price_ac', v => v === null || v === '' ? null : parseFloat(v));
    copyIfPresent('sellingPriceNonAC', 'selling_price_non_ac', v => v === null || v === '' ? null : parseFloat(v));
    copyIfPresent('taxProfile', 'tax_profile');
    copyIfPresent('dietaryType', 'dietary_type');
    copyIfPresent('portionSize', 'portion_size');
    copyIfPresent('availabilityStatus', 'availability_status');
    copyIfPresent('lifecycleStatus', 'lifecycle_status');
    copyIfPresent('recipeId', 'recipe_id');
    copyIfPresent('routing', 'routing');
    copyIfPresent('recipeNotes', 'recipe_notes');
    copyIfPresent('spicinessLevel', 'spiciness_level');
    copyIfPresent('region', 'region');
    result.updated_at = new Date().toISOString();
    const rawData = p.data || p;
    const unnested = (rawData && rawData.data && typeof rawData.data === 'object') ? { ...rawData.data, ...rawData } : { ...rawData };
    delete unnested.data;
    result.data = {
      ...unnested,
      ...(result.recipe_id !== undefined ? { recipeId: result.recipe_id } : {}),
      ...(result.availability_status !== undefined ? { availabilityStatus: result.availability_status } : {}),
      ...(result.lifecycle_status !== undefined ? { lifecycleStatus: result.lifecycle_status } : {})
    };
  } else if (entityName === 'recipes') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('recipeCode', 'recipe_code');
    copyIfPresent('recipeName', 'recipe_name');
    copyIfPresent('menuItemId', 'menu_item_id');
    copyIfPresent('version', 'version');
    copyIfPresent('status', 'status');
    copyIfPresent('yieldQuantity', 'yield_quantity', v => parseFloat(v) || 1);
    copyIfPresent('yieldUom', 'yield_uom');
    copyIfPresent('portionCount', 'portion_count', v => parseInt(v) || 1);
    copyIfPresent('prepTimeMinutes', 'prep_time_minutes', v => parseInt(v) || 15);
    copyIfPresent('cookTimeMinutes', 'cook_time_minutes', v => parseInt(v) || 15);
    copyIfPresent('totalCost', 'total_cost', v => parseFloat(v) || 0);
    copyIfPresent('costPerPortion', 'cost_per_portion', v => parseFloat(v) || 0);
    copyIfPresent('costSnapshotAtApproval', 'cost_snapshot_at_approval');
    copyIfPresent('instructions', 'instructions');
    result.updated_at = new Date().toISOString();
    const rawData = p.data || p;
    const unnested = (rawData && rawData.data && typeof rawData.data === 'object') ? { ...rawData.data, ...rawData } : { ...rawData };
    delete unnested.data;
    result.data = {
      ...unnested,
      ...(result.status !== undefined ? { status: result.status } : {}),
      ...(result.total_cost !== undefined ? { totalCost: result.total_cost } : {}),
      ...(result.cost_per_portion !== undefined ? { costPerPortion: result.cost_per_portion } : {}),
      ...(p.variantId ? { variantId: p.variantId } : {}),
      ...(p.variantName ? { variantName: p.variantName } : {}),
      ...(p.ingredients ? { ingredients: p.ingredients } : {}),
      ...(p.glassware ? { glassware: p.glassware } : {}),
      ...(p.instructions ? { instructions: p.instructions } : {})
    };
  } else if (entityName === 'stock_balances') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('locationCode', 'location_code');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('quantity', 'quantity', v => parseFloat(v) || 0);
    copyIfPresent('unitCost', 'unit_cost', v => parseFloat(v) || 0);
    copyIfPresent('valuation', 'valuation', v => parseFloat(v) || 0);
    result.updated_at = new Date().toISOString();
    // Synchronize embedded data payload and unnest any legacy recursive data wrappers
    if (result.quantity !== undefined || result.valuation !== undefined) {
      const rawData = p.data || p;
      const unnested = (rawData && rawData.data && typeof rawData.data === 'object') ? { ...rawData.data, ...rawData } : { ...rawData };
      delete unnested.data;
      result.data = {
        ...unnested,
        ...(result.quantity !== undefined ? { quantity: result.quantity } : {}),
        ...(result.valuation !== undefined ? { valuation: result.valuation } : {})
      };
    }
  } else if (entityName === 'orders') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('orderNumber', 'order_number');
    copyIfPresent('tableId', 'table_id');
    copyIfPresent('tableCode', 'table_id');
    copyIfPresent('waiterId', 'waiter_id');
    copyIfPresent('orderStatus', 'status');
    copyIfPresent('status', 'status');
    copyIfPresent('totalAmount', 'total_amount', v => parseFloat(v) || 0);
    copyIfPresent('items', 'items');
    result.data = {
      ...(p.data || p),
      ...(result.status ? { status: result.status, orderStatus: result.status } : {}),
      ...(result.items ? { items: result.items } : {}),
      ...(p.tickets ? { tickets: p.tickets } : {})
    };
  } else if (entityName === 'table_sessions') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('tableNumber', 'table_number', v => parseInt(v) || null);
    copyIfPresent('tableCode', 'table_code');
    copyIfPresent('status', 'status');
    copyIfPresent('billStatus', 'bill_status');
    result.data = {
      ...(p.data || p),
      ...(result.status ? { status: result.status } : {}),
      ...(result.bill_status ? { billStatus: result.bill_status, bill_status: result.bill_status } : {}),
      ...(result.table_code ? { tableCode: result.table_code, table_code: result.table_code } : {})
    };
  } else if (entityName === 'bill_revisions') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sessionId', 'session_id');
    copyIfPresent('billNumber', 'bill_number');
    copyIfPresent('revisionNumber', 'revision_number', v => parseInt(v) || 1);
    copyIfPresent('grandTotal', 'grand_total', v => parseFloat(v) || 0);
    copyIfPresent('revisionStatus', 'revision_status');
    copyIfPresent('invoiceStatus', 'invoice_status');
    copyIfPresent('paymentStatus', 'payment_status');
    result.data = {
      ...(p.data || p),
      ...(result.revision_status ? { revisionStatus: result.revision_status, status: result.revision_status } : {}),
      ...(result.invoice_status ? { invoiceStatus: result.invoice_status } : {}),
      ...(result.payment_status ? { paymentStatus: result.payment_status } : {})
    };
  } else if (entityName === 'orders') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('orderNumber', 'order_number');
    copyIfPresent('tableId', 'table_id');
    copyIfPresent('tableCode', 'table_id');
    copyIfPresent('waiterId', 'waiter_id');
    copyIfPresent('status', 'status');
    copyIfPresent('totalAmount', 'total_amount', v => parseFloat(v) || 0);
    if (p.items !== undefined) result.items = Array.isArray(p.items) ? p.items : (p.data?.items || []);
    
    const existingData = (p.data && typeof p.data === 'object') ? p.data : {};
    const sId = p.sessionId || p.session_id || existingData.sessionId || existingData.session_id;
    result.data = {
      ...existingData,
      ...(sId ? { sessionId: sId, session_id: sId } : {}),
      ...(p.tableNumber ? { tableNumber: p.tableNumber } : {}),
      ...(p.tableCode ? { tableCode: p.tableCode } : {}),
      ...(p.status ? { status: p.status, orderStatus: p.status } : {}),
      ...(p.items ? { items: p.items } : {}),
      ...(p.tickets ? { tickets: p.tickets } : {})
    };
  } else if (entityName === 'invoices') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sessionId', 'session_id');
    copyIfPresent('invoiceNumber', 'invoice_number');
    copyIfPresent('billNumber', 'bill_number');
    copyIfPresent('grandTotal', 'grand_total', v => parseFloat(v) || 0);
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'invoice_corrections') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sessionId', 'session_id');
    copyIfPresent('invoiceNumbers', 'invoice_numbers');
    copyIfPresent('status', 'correction_status');
    result.data = { ...(p.data || p), ...(result.correction_status ? { status: result.correction_status } : {}) };
  } else if (entityName === 'payments') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sessionId', 'session_id');
    copyIfPresent('billNumber', 'bill_number');
    copyIfPresent('invoiceNumber', 'invoice_number');
    copyIfPresent('amount', 'amount', v => parseFloat(v) || 0);
    copyIfPresent('paymentMethod', 'payment_method');
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'cancellation_requests') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sessionId', 'session_id');
    copyIfPresent('orderId', 'order_id');
    copyIfPresent('orderLineId', 'order_line_id');
    copyIfPresent('ticketId', 'ticket_id');
    copyIfPresent('station', 'station');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('itemName', 'item_name');
    copyIfPresent('quantity', 'quantity', v => parseFloat(v) || 0);
    copyIfPresent('status', 'status');
    copyIfPresent('reasonCode', 'reason_code');
    copyIfPresent('decidedBy', 'decided_by');
    copyIfPresent('decidedAt', 'decided_at');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'prepared_item_holds') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sourceSessionId', 'source_session_id');
    copyIfPresent('sourceOrderId', 'source_order_id');
    copyIfPresent('sourceOrderLineId', 'source_order_line_id');
    copyIfPresent('sourceTicketId', 'source_ticket_id');
    copyIfPresent('sourceRequestId', 'source_request_id');
    copyIfPresent('station', 'station');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('itemName', 'item_name');
    copyIfPresent('quantity', 'quantity', v => parseFloat(v) || 0);
    copyIfPresent('status', 'status');
    copyIfPresent('consumedCost', 'consumed_cost', v => parseFloat(v) || 0);
    copyIfPresent('wasteAmount', 'waste_amount', v => parseFloat(v) || 0);
    copyIfPresent('holdExpiresAt', 'hold_expires_at');
    copyIfPresent('lineage', 'lineage');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'disposition_policies') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('station', 'station');
    copyIfPresent('categoryCode', 'category_code');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('allowHold', 'allow_hold', v => v !== false);
    copyIfPresent('holdMinutes', 'hold_minutes', v => parseInt(v) || 0);
    copyIfPresent('defaultDisposition', 'default_disposition');
    copyIfPresent('decideBy', 'decide_by');
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'stock_transfers') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('transferNumber', 'transfer_number');
    copyIfPresent('transferNo', 'transfer_number');
    copyIfPresent('transfer_no', 'transfer_number');
    copyIfPresent('fromLocationCode', 'from_location_code');
    copyIfPresent('toLocationCode', 'to_location_code');
    copyIfPresent('status', 'status');
  } else if (entityName === 'stock_issues') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('issueNumber', 'issue_number');
    copyIfPresent('issueNo', 'issue_number');
    copyIfPresent('issue_no', 'issue_number');
    copyIfPresent('locationCode', 'location_code');
    copyIfPresent('department', 'department');
    copyIfPresent('status', 'status');
  } else if (entityName === 'stock_adjustments') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('adjustmentNumber', 'adjustment_number');
    copyIfPresent('adjustmentNo', 'adjustment_number');
    copyIfPresent('adjustment_no', 'adjustment_number');
    copyIfPresent('locationCode', 'location_code');
    copyIfPresent('reason', 'reason');
    copyIfPresent('status', 'status');
  } else if (entityName === 'stock_counts') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('countNumber', 'count_number');
    copyIfPresent('countNo', 'count_number');
    copyIfPresent('count_no', 'count_number');
    copyIfPresent('locationCode', 'location_code');
    copyIfPresent('status', 'status');
  } else if (entityName === 'stock_operations') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('operationId', 'operation_id');
    copyIfPresent('operationType', 'operation_type');
    copyIfPresent('status', 'status');
    copyIfPresent('referenceType', 'reference_type');
    copyIfPresent('referenceId', 'reference_id');
    copyIfPresent('referenceLineId', 'reference_line_id');
    copyIfPresent('recipeId', 'recipe_id');
    copyIfPresent('recipeVersion', 'recipe_version');
    copyIfPresent('occurredAt', 'occurred_at');
    copyIfPresent('performedBy', 'performed_by');
    copyIfPresent('metadata', 'metadata');
  } else if (entityName === 'stock_transactions') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('operationId', 'operation_id');
    copyIfPresent('transactionType', 'transaction_type');
    copyIfPresent('status', 'status');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('itemName', 'item_name');
    copyIfPresent('locationCode', 'location_code');
    copyIfPresent('quantity', 'quantity', v => parseFloat(v) || 0);
    copyIfPresent('uom', 'uom');
    copyIfPresent('unitCost', 'unit_cost', v => parseFloat(v) || 0);
    copyIfPresent('totalCost', 'total_cost', v => parseFloat(v) || 0);
    copyIfPresent('reversalOfOperationId', 'reversal_of_operation_id');
    copyIfPresent('reversalReason', 'reversal_reason');
    copyIfPresent('occurredAt', 'occurred_at');
    copyIfPresent('performedBy', 'performed_by');
  } else if (entityName === 'inventory_categories' || entityName === 'categories') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('categoryCode', 'category_code');
    copyIfPresent('categoryName', 'category_name');
    copyIfPresent('categoryType', 'category_type');
    if (p.data !== undefined) {
      result.data = p.data;
    } else {
      const currentData = {};
      if (p.productFamilyCode || p.product_family_code) currentData.productFamilyCode = p.productFamilyCode || p.product_family_code;
      if (p.productFamilyName || p.product_family_name) currentData.productFamilyName = p.productFamilyName || p.product_family_name;
      if (p.defaultUom || p.default_uom) currentData.defaultUom = p.defaultUom || p.default_uom;
      if (p.status) currentData.status = p.status;
      if (p.description) currentData.description = p.description;
      if (Object.keys(currentData).length > 0) result.data = currentData;
    }
  } else if (entityName === 'retail_products') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('productCode', 'product_code');
    copyIfPresent('itemCode', 'item_code');
    copyIfPresent('name', 'name');
    copyIfPresent('mrp', 'mrp', v => parseFloat(v) || 0);
    copyIfPresent('sellingPrice', 'selling_price', v => parseFloat(v) || 0);
    copyIfPresent('barcode', 'barcode');
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'retail_categories') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('code', 'code');
    copyIfPresent('name', 'name');
    copyIfPresent('parentCode', 'parent_code');
    copyIfPresent('sortOrder', 'sort_order', v => parseInt(v) || 0);
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'retail_sales') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('saleNumber', 'sale_number');
    copyIfPresent('status', 'status');
    copyIfPresent('invoiceNumber', 'invoice_number');
    copyIfPresent('settlementId', 'settlement_id');
    copyIfPresent('correlationId', 'correlation_id');
    copyIfPresent('grandTotal', 'grand_total', v => parseFloat(v) || 0);
    copyIfPresent('registerId', 'register_id');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'cash_registers') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('registerId', 'register_id');
    copyIfPresent('status', 'status');
    copyIfPresent('openingBalance', 'opening_balance', v => parseFloat(v) || 0);
    copyIfPresent('cashIn', 'cash_in', v => parseFloat(v) || 0);
    copyIfPresent('cashOut', 'cash_out', v => parseFloat(v) || 0);
    copyIfPresent('refunds', 'refunds', v => parseFloat(v) || 0);
    copyIfPresent('expectedClosing', 'expected_closing', v => parseFloat(v) || 0);
    copyIfPresent('physicalClosing', 'physical_closing', v => parseFloat(v) || 0);
    copyIfPresent('closedAt', 'closed_at');
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'register_transactions') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('registerId', 'register_id');
    copyIfPresent('transactionType', 'transaction_type');
    copyIfPresent('paymentMethod', 'payment_method');
    copyIfPresent('amount', 'amount', v => parseFloat(v) || 0);
    copyIfPresent('correlationId', 'correlation_id');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'shift_registers') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('status', 'status');
    copyIfPresent('registerCode', 'register_code');
    copyIfPresent('deviceId', 'device_id');
    copyIfPresent('openedBy', 'opened_by');
    copyIfPresent('openedAt', 'opened_at');
    copyIfPresent('countedAt', 'counted_at');
    copyIfPresent('closedBy', 'closed_by');
    copyIfPresent('closedAt', 'closed_at');
    result.updated_at = new Date().toISOString();
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'production_batches') {
    copyIfPresent('id', 'id');
    copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('batchNumber', 'batch_number');
    copyIfPresent('recipeId', 'recipe_id');
    copyIfPresent('station', 'station');
    copyIfPresent('status', 'status');
    copyIfPresent('plannedPortions', 'planned_portions', v => parseInt(v) || 0);
    copyIfPresent('actualPortionsProduced', 'actual_portions_produced', v => parseInt(v) || 0);
    copyIfPresent('completedBy', 'completed_by');
    copyIfPresent('completedAt', 'completed_at');
    result.updated_at = new Date().toISOString();
    result.data = { ...(p.data || p), ...(result.status ? { status: result.status } : {}) };
  } else if (entityName === 'attendance') {
    copyIfPresent('employee_id', 'employee_id');
    copyIfPresent('employeeId', 'employee_id');
    copyIfPresent('clock_in_time', 'clock_in_time');
    copyIfPresent('clockInTime', 'clock_in_time');
    copyIfPresent('clock_out_time', 'clock_out_time');
    copyIfPresent('clockOutTime', 'clock_out_time');
    copyIfPresent('duration_ms', 'duration_ms');
    copyIfPresent('durationMs', 'duration_ms');
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'system_config') {
    copyIfPresent('section', 'section');
    result.data = (p.data && p.data.values) ? p.data : { values: p.values || (p.data || {}) };
    result.updated_at = new Date().toISOString();
  } else if (entityName === 'devices') {
    copyIfPresent('device_name', 'device_name');
    copyIfPresent('name', 'device_name');
    copyIfPresent('device_type', 'device_type');
    copyIfPresent('deviceProfile', 'device_type');
    copyIfPresent('ip_address', 'ip_address');
    copyIfPresent('ip', 'ip_address');
    copyIfPresent('status', 'status');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'roles') {
    copyIfPresent('name', 'name');
    copyIfPresent('workspace', 'workspace');
    copyIfPresent('permissions', 'permissions');
    result.updated_at = new Date().toISOString();
    result.data = { ...(p.data || p) };
  } else if (entityName === 'storage_locations') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('locationCode', 'location_code'); copyIfPresent('locationName', 'location_name');
    copyIfPresent('parentLocationCode', 'parent_location_code');
    copyIfPresent('locationType', 'storage_type'); copyIfPresent('storageType', 'storage_type');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'inventory_uoms') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('uomCode', 'uom_code'); copyIfPresent('uomName', 'uom_name');
    copyIfPresent('uomFamily', 'uom_family'); copyIfPresent('isBaseUnit', 'is_base_unit');
    copyIfPresent('conversionFactor', 'conversion_factor', v => parseFloat(v) || 1);
    result.data = { ...(p.data || p) };
  } else if (entityName === 'employees') {
    copyIfPresent('id', 'id'); copyIfPresent('identityId', 'identity_id');
    copyIfPresent('tenantId', 'tenant_id'); copyIfPresent('employeeCode', 'employee_code');
    copyIfPresent('name', 'name'); copyIfPresent('roleId', 'role_id');
    copyIfPresent('workspaceDefault', 'workspace_default'); copyIfPresent('status', 'status');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'supplier_catalog' || entityName === 'supplier_catalogue') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('supplierCode', 'supplier_code'); copyIfPresent('itemCode', 'item_code');
    copyIfPresent('supplierSku', 'supplier_sku'); copyIfPresent('purchaseUom', 'purchase_uom');
    copyIfPresent('unitPrice', 'current_price', v => parseFloat(v) || 0);
    copyIfPresent('currentPrice', 'current_price', v => parseFloat(v) || 0);
    copyIfPresent('lastPurchasePrice', 'last_purchase_price', v => parseFloat(v) || 0);
    copyIfPresent('lastPurchaseAt', 'last_purchase_at'); copyIfPresent('averagePurchasePrice', 'average_purchase_price', v => parseFloat(v) || 0);
    copyIfPresent('status', 'status'); result.data = { ...(p.data || p) };
  } else if (entityName === 'recipe_ingredients') {
    copyIfPresent('id', 'id'); copyIfPresent('recipeId', 'recipe_id');
    copyIfPresent('tenantId', 'tenant_id'); copyIfPresent('inventoryItemCode', 'inventory_item_code');
    copyIfPresent('inventoryItemName', 'inventory_item_name'); copyIfPresent('itemType', 'item_type');
    copyIfPresent('quantity', 'quantity', v => parseFloat(v) || 0); copyIfPresent('uom', 'uom');
    copyIfPresent('unitCostSnapshot', 'unit_cost_snapshot', v => parseFloat(v) || 0);
    copyIfPresent('lineCost', 'line_cost', v => parseFloat(v) || 0);
    copyIfPresent('recipeWastagePercent', 'recipe_wastage_percent', v => parseFloat(v) || 0);
    result.data = { ...(p.data || p) };
  } else if (entityName === 'tables_master') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('areaId', 'area_id'); copyIfPresent('tableCode', 'table_code');
    copyIfPresent('seats', 'seats', v => parseInt(v) || 0);
    copyIfPresent('shape', 'shape'); copyIfPresent('status', 'status');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'dining_areas') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('areaCode', 'area_code'); copyIfPresent('areaName', 'area_name');
    copyIfPresent('areaType', 'area_type'); copyIfPresent('status', 'status');
    copyIfPresent('pricingMode', 'pricing_mode');
    result.data = { ...(p.data || p), ...(p.pricingMode !== undefined ? { pricingMode: p.pricingMode } : {}) };
  } else if (entityName === 'supplier_invoices') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('supplierInvoiceNumber', 'invoice_number'); copyIfPresent('invoiceNumber', 'invoice_number');
    copyIfPresent('supplierCode', 'supplier_code'); copyIfPresent('supplierName', 'supplier_name');
    copyIfPresent('poNumber', 'po_number'); copyIfPresent('invoiceDate', 'invoice_date');
    copyIfPresent('dueDate', 'due_date'); copyIfPresent('subtotal', 'subtotal', v => parseFloat(v) || 0);
    copyIfPresent('taxAmount', 'tax_amount', v => parseFloat(v) || 0);
    copyIfPresent('grandTotal', 'grand_total', v => parseFloat(v) || 0);
    copyIfPresent('status', 'status'); copyIfPresent('matchStatus', 'match_status');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'supplier_payments') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('paymentNumber', 'payment_number'); copyIfPresent('supplierInvoiceId', 'supplier_invoice_id');
    copyIfPresent('supplierInvoiceNumber', 'invoice_number'); copyIfPresent('supplierCode', 'supplier_code');
    copyIfPresent('supplierName', 'supplier_name'); copyIfPresent('amount', 'amount', v => parseFloat(v) || 0);
    copyIfPresent('paymentMethod', 'payment_method'); copyIfPresent('referenceUtr', 'reference_utr');
    copyIfPresent('paymentDate', 'payment_date'); copyIfPresent('paidBy', 'paid_by');
    copyIfPresent('status', 'status'); result.data = { ...(p.data || p) };
  } else if (entityName === 'inventory_requests' || entityName === 'stock_requisitions') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('requestNumber', 'request_number'); copyIfPresent('department', 'department');
    copyIfPresent('status', 'status'); result.data = { ...(p.data || p) };
  } else if (entityName === 'session_audit_logs') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('sessionId', 'session_id'); copyIfPresent('eventType', 'event_type');
    result.data = { ...(p.data || p) };
  } else if (entityName === 'identities') {
    copyIfPresent('id', 'id'); copyIfPresent('tenantId', 'tenant_id');
    copyIfPresent('pinHash', 'pin_hash'); copyIfPresent('pin_hash', 'pin_hash');
    copyIfPresent('status', 'status');
  } else {
    // Unknown entity schemas must fail closed. Raw camelCase passthrough is
    // guaranteed to produce PostgREST column errors and can bypass projection.
    throw new Error(`NO_PATCH_PROJECTION_FOR_ENTITY:${entityName}`);
  }

  if (Object.keys(result).length === 0) {
    throw new Error(`EMPTY_PATCH_PROJECTION_FOR_ENTITY:${entityName}`);
  }

  return result;
}
