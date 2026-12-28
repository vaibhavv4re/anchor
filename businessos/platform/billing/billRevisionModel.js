/**
 * BusinessOS Platform - Bill Revision & Snapshot Ledger (PD-010 & PD-012)
 * Manages versioned, immutable financial bill snapshots (Revision 1, Revision 2, etc.)
 * Integrates with TenantModel tax configuration and DataGateway Supabase cloud sync.
 * Preserves gross sales, first-class discount records, dynamic tax lines, and charges.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { tenantModel } from '../tenant/tenantModel.js';
import { orderModel } from '../ordering/orderModel.js';
import { sessionProjectionService } from '../session/sessionProjectionService.js';
import { taxConfigurationModel } from '../accounting/taxConfigurationModel.js';
import { menuMasterModel } from '../ordering/menuMasterModel.js';

class BillRevisionModel {
  constructor() {
    this._initSeedData();
  }

  _initSeedData() {
    if (!offlineStore.getCollection('bill_revisions')) {
      offlineStore.setCollection('bill_revisions', []);
    }
  }

  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
  }

  /**
   * Ensure each bill line carries the identity the tax engine needs to resolve
   * its rule (itemCode + menu category). Falls back to the menu master when an
   * incoming line lacks a category (older orders, projections, void edits).
   */
  _enrichItemsForTax(items = [], tenantId = null) {
    return (items || []).map(it => {
      const itemCode = it.itemCode || it.itemId || it.id || null;
      let menuItem = null;
      if (itemCode) {
        try {
          menuItem = menuMasterModel.getItem(itemCode)
            || menuMasterModel.getAllMenuItems().find(m => m.itemCode === itemCode || m.id === itemCode);
        } catch (_) {}
      }

      // Preserve line-level values, but always enrich from the authoritative
      // menu master so fiscal metadata is not lost when a line already has a category.
      const category = it.category || it.rawCategory || (menuItem && menuItem.category) || null;
      return {
        ...it,
        itemCode,
        category,
        taxCategoryCode: it.taxCategoryCode || (menuItem && menuItem.taxCategoryCode) || null,
        fiscalClassification: it.fiscalClassification || (menuItem && menuItem.fiscalClassification) || null,
        isLiquor: it.isLiquor !== undefined ? it.isLiquor : (menuItem ? menuItem.isLiquor : undefined)
      };
    });
  }

  _getTenantId(providedTenantId = null) {
    if (providedTenantId) return providedTenantId;
    if (typeof sessionStorage !== 'undefined') {
      try {
        const session = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        return session.tenantId || 'tenant_h0qc7wf';
      } catch (_) {}
    }
    return 'tenant_h0qc7wf';
  }

  /**
   * Create a new immutable Bill Revision snapshot.
   * Pulls dynamic tax lines and charges from TenantModel configuration.
   * @param {Object} params { sessionId, tableNumber, tableCode, items, subtotal, discountRecords, waiterId, waiterName, tenantId, correlationId }
   * @returns {Object} Bill Revision Record
   */
  async createRevision({ sessionId, tableNumber, tableCode, items = [], subtotal = 0, discountRecords = [], waiterId = 'emp-waiter', waiterName = 'Staff', tenantId = null, correlationId = null, operationId = null, includeServiceCharge = false, billingSource = 'WAITER', createdByRole = null, createdById = null, createdByName = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const primaryTenant = tenantModel.getPrimaryTenant() || {};
    
    const cid = correlationId || 'BILLREV-' + (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
    const opId = operationId || cid;
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) await dg.getCollection('bill_revisions', targetTenantId);
    const existingRevisions = this.getRevisionsForSession(sessionId, targetTenantId);

    // Idempotency check: if operationId or correlationId already processed, return existing revision
    const existingMatch = existingRevisions.find(r => r.correlationId === cid || r.operationId === opId);
    if (existingMatch) return existingMatch;
    
    if (!dg?.authoritativeMode && dg && typeof dg.isOperationProcessed === 'function' && dg.isOperationProcessed(opId)) {
      const match = existingRevisions.find(r => r.correlationId === cid || r.operationId === opId);
      if (match) return match;
    }
    if (!dg?.authoritativeMode && dg && typeof dg.markOperationProcessed === 'function') {
      dg.markOperationProcessed(opId);
    }
    
    // Mark previous revisions as SUPERSEDED if still GENERATED
    if (!dg?.authoritativeMode) {
      existingRevisions.forEach(r => {
        if (r.revisionStatus === 'GENERATED' || r.revisionStatus === 'RECALLED') r.revisionStatus = 'SUPERSEDED';
      });
    }

    const revisionNumber = existingRevisions.length + 1;
    const revisionId = 'rev_' + Math.random().toString(36).substring(2, 9);
    const billNumber = existingRevisions.length > 0 ? existingRevisions[0].billNumber : `BILL-2026-${Math.floor(1000 + Math.random() * 9000)}`;
    const now = new Date().toISOString();

    // 0-Items Safety Gate: Never allow a ₹0 bill when active orders exist for the session
    let finalItems = Array.isArray(items) ? [...items] : [];
    // Defensive: cancelled/voided lines never reach the bill snapshot (the session
    // projection already excludes them; direct order.items callers might not).
    finalItems = finalItems.filter(it => {
      const s = String(it.itemStatus || it.status || '').toUpperCase();
      return s !== 'CANCELLED' && s !== 'VOIDED';
    });
    let finalSubtotal = parseFloat(subtotal) || 0;

    if (finalItems.length === 0) {
      const sessionOrders = sessionId ? orderModel.getOrdersForSession(sessionId, targetTenantId) : [];
      const billableOrders = sessionOrders.filter(o => o.status !== 'CANCELLED' && o.status !== 'VOIDED');

      if (billableOrders.length > 0) {
        // Attempt authoritative recovery from sessionProjectionService
        const proj = sessionProjectionService.getSessionProjection(sessionId, targetTenantId);
        if (proj && Array.isArray(proj.itemizedList) && proj.itemizedList.length > 0) {
          finalItems = proj.itemizedList;
          finalSubtotal = proj.subtotal || finalSubtotal;
        } else {
          console.error(`[billRevisionModel] ❌ Refusing to generate empty bill revision for session ${sessionId} with ${billableOrders.length} active orders.`);
          throw new Error('CANNOT_GENERATE_EMPTY_BILL_FOR_ACTIVE_ORDERS');
        }
      } else {
        console.error(`[billRevisionModel] ❌ Refusing to generate bill revision for session ${sessionId} with zero billable items.`);
        throw new Error('CANNOT_GENERATE_BILL_FOR_EMPTY_SESSION');
      }
    }

    // 1. Financial calculation via the Centralized Tax Configuration engine.
    // Tax is computed PER LINE so food (GST) and explicitly-marked liquor
    // (State VAT) are taxed correctly, replacing the old whole-bill flat rate.
    const taxEngineItems = this._enrichItemsForTax(finalItems, targetTenantId);
    const billTax = taxConfigurationModel.computeBillTax({
      items: taxEngineItems,
      discountRecords: discountRecords || [],
      isIntraState: true,
      tenantId: targetTenantId,
      includeServiceCharge
    });

    const grossSales = billTax.grossSales || finalSubtotal || 0;
    const discountsTotal = billTax.discountsTotal || 0;
    const taxableAmount = billTax.taxableAmount;
    const cgstPercent = billTax.cgstPercent;
    const sgstPercent = billTax.sgstPercent;
    const serviceChargePercent = billTax.serviceChargePercent;
    const cgstAmount = billTax.cgstAmount;
    const sgstAmount = billTax.sgstAmount;
    const serviceChargeAmount = billTax.serviceChargeAmount;
    const taxLines = billTax.taxLines;
    const charges = billTax.charges;
    const grandTotal = billTax.grandTotal;
    const preRoundGrandTotal = billTax.preRoundGrandTotal ?? grandTotal;
    const roundOffAmount = billTax.roundOffAmount ?? 0;

    const revisionRecord = {
      id: revisionId,
      revisionId,
      tenantId: targetTenantId,
      tenant_id: targetTenantId,
      sessionId,
      session_id: sessionId,
      tableNumber: parseInt(tableNumber) || 1,
      tableCode: tableCode || `T-${String(tableNumber).padStart(2, '0')}`,
      billNumber,
      bill_number: billNumber,
      revisionNumber,
      revision_number: revisionNumber,
      
      // Commercial History Breakdown
      grossSales,
      subtotal: grossSales,
      discountsTotal,
      discountRecords: Array.isArray(discountRecords) ? discountRecords : [],
      taxableAmount,
      
      // Dynamic Tax & Charge Arrays
      taxLines,
      charges,
      // Food(GST) vs Bar(VAT) fiscal split, produced by the tax engine so the
      // cashier/invoice render separated sections without re-classifying lines.
      fiscalSections: billTax.fiscalSections || [],
      cgstPercent,
      cgstAmount,
      sgstPercent,
      sgstAmount,
      serviceChargePercent,
      serviceChargeAmount,
      serviceChargeApplied: includeServiceCharge,
      
      preRoundGrandTotal,
      roundOffAmount,
      grandTotal,
      grand_total: grandTotal,
      items: (finalItems || []).map((it, idx) => {
        const lineTax = (billTax.lineTaxes || [])[idx] || {};
        return {
          itemId: it.itemId || it.id,
          itemCode: it.itemCode || it.itemId || it.id,
          name: it.name || it.itemName || 'Menu Item',
          quantity: parseInt(it.quantity || it.qty || 1, 10),
          price: parseFloat(it.price || it.unitPrice || 0),
          lineTotal: parseFloat(it.lineTotal || (parseFloat(it.price || 0) * (it.quantity || 1))),
          category: it.category || it.rawCategory || null,
          fiscalClassification: it.fiscalClassification || null,
          isLiquor: it.isLiquor === true,
          taxCategoryCode: lineTax.taxCategoryCode || it.taxCategoryCode || null,
          taxRuleCode: lineTax.taxRuleCode || null,
          originalPrice: it.originalPrice !== undefined ? parseFloat(it.originalPrice) : parseFloat(it.price || it.unitPrice || 0),
          priceOverride: it.priceOverride || null,
          isCustom: it.isCustom === true
        };
      }),
      waiterId: waiterId || 'emp-waiter',
      waiterName: waiterName || 'Staff',
      billingSource,
      createdByRole,
      createdById,
      createdByName,
      
      // Explicit Separated Statuses
      revisionStatus: 'GENERATED', // 'GENERATED' | 'RECALLED' | 'SUPERSEDED' | 'ACCEPTED'
      invoiceStatus: 'NOT_ISSUED', // 'NOT_ISSUED' | 'ISSUED' | 'CANCELLED'
      paymentStatus: 'UNPAID',     // 'UNPAID' | 'PARTIALLY_PAID' | 'PAID'
      status: 'GENERATED',         // Backward compatibility
      
      recallReason: null,
      invoiceNumber: null,         // Assigned ONLY when invoiceModel issues invoice
      createdAt: now,
      updatedAt: now,
      correlationId: cid,
      operationId: opId
    };

    let savedRevision = revisionRecord;
    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_anchor_create_bill_revision', {
        p_tenant_id: targetTenantId,
        p_session_id: sessionId,
        p_operation_id: opId,
        p_payload: revisionRecord
      });
      const payload = response.data || {};
      if (payload.success !== true || !payload.revision) throw new Error(payload.error || 'BILL_REVISION_CREATE_NOT_CONFIRMED');
      await dg.getCollection('bill_revisions', targetTenantId);
      savedRevision = await dg.getById('bill_revisions', payload.revision.id, targetTenantId);
      if (!savedRevision) throw new Error('BILL_REVISION_COMMITTED_BUT_NOT_READABLE');
    } else if (dg && typeof dg.create === 'function') {
      savedRevision = await dg.create('bill_revisions', revisionRecord) || revisionRecord;
    } else if (typeof window === 'undefined') {
      offlineStore.appendItem('bill_revisions', revisionRecord);
    } else {
      throw new Error('SUPABASE_REQUIRED: bill revision cannot be saved without DataGateway.');
    }

    platformEventBus.publish('bill:revision:created', {
      revisionId: savedRevision.id || savedRevision.revisionId,
      sessionId: savedRevision.sessionId || sessionId,
      tableNumber: savedRevision.tableNumber,
      billNumber: savedRevision.billNumber,
      revisionNumber: savedRevision.revisionNumber,
      grandTotal: savedRevision.grandTotal,
      correlationId: cid,
      timestamp: now,
      serverPersisted: !!dg?.authoritativeMode
    });

    return savedRevision;
  }

  /**
   * Retrieve all bill revision snapshots for a session
   */
  getRevisionsForSession(sessionId, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const all = offlineStore.getCollection('bill_revisions') || [];
    // Supabase stores the revision payload in the JSONB "data" column while
    // the indexed columns (session_id, revision_number, grand_total, statuses)
    // remain at the row root. Older hydration paths can therefore expose a raw
    // database row instead of the flattened domain object expected by Cashier.
    // Normalize both shapes here, at the model boundary, so every consumer sees
    // the same immutable snapshot and item lines.
    return all
      .map(row => {
        const payload = row && row.data && typeof row.data === 'object' && !Array.isArray(row.data)
          ? row.data
          : {};
        const normalized = { ...payload, ...row };
        normalized.sessionId = row.sessionId || row.session_id || payload.sessionId || payload.session_id;
        normalized.session_id = normalized.sessionId;
        normalized.revisionNumber = Number(row.revisionNumber ?? row.revision_number ?? payload.revisionNumber ?? payload.revision_number ?? 0);
        normalized.revision_number = normalized.revisionNumber;
        normalized.grandTotal = Number(row.grandTotal ?? row.grand_total ?? payload.grandTotal ?? payload.grand_total ?? 0);
        normalized.grand_total = normalized.grandTotal;
        normalized.items = Array.isArray(row.items) ? row.items : (Array.isArray(payload.items) ? payload.items : []);
        normalized.tenantId = row.tenantId || row.tenant_id || payload.tenantId || payload.tenant_id;
        normalized.tenant_id = normalized.tenantId;
        return normalized;
      })
      .filter(r => r.sessionId === sessionId && (!targetTenantId || r.tenantId === targetTenantId))
      .sort((a, b) => a.revisionNumber - b.revisionNumber);
  }

  /**
   * Get latest bill revision snapshot for a session
   */
  getLatestRevisionForSession(sessionId, tenantId = null) {
    const revisions = this.getRevisionsForSession(sessionId, tenantId);
    return revisions.length > 0 ? revisions[revisions.length - 1] : null;
  }

  /**
   * Submit the waiter's edited copy of a recalled bill as a new immutable
   * revision. The recalled snapshot remains in the ledger for audit/history.
   */
  async resubmitRecalledRevision({ sessionId, items = [], waiterId = 'emp-waiter', waiterName = 'Staff', tenantId = null } = {}) {
    if (!sessionId) return { success: false, error: 'SESSION_REQUIRED' };
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) await dg.getCollection('bill_revisions', tenantId);
    const latest = this.getLatestRevisionForSession(sessionId, tenantId);
    if (!latest || String(latest.revisionStatus || latest.status || '').toUpperCase() !== 'RECALLED') {
      return { success: false, error: 'NO_RECALLED_BILL_TO_EDIT' };
    }
    if (String(latest.invoiceStatus || '').toUpperCase() === 'ISSUED' || latest.invoiceNumber) {
      return { success: false, error: 'ISSUED_INVOICE_CANNOT_BE_EDITED' };
    }
    if (String(latest.paymentStatus || '').toUpperCase() !== 'UNPAID') {
      return { success: false, error: 'PAID_OR_PARTIALLY_PAID_BILL_CANNOT_BE_EDITED' };
    }

    const revisedItems = (Array.isArray(items) ? items : [])
      .filter(item => item && !['CANCELLED', 'VOIDED'].includes(String(item.itemStatus || item.status || '').toUpperCase()))
      .map(item => {
        const quantity = Number(item.quantity || item.qty || 0);
        const price = Number(item.price || item.unitPrice || item.sellingPrice || 0);
        if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price < 0) {
          throw new Error('INVALID_REVISED_BILL_ITEM');
        }
        return { ...item, quantity, price, lineTotal: Math.round(price * quantity * 100) / 100 };
      });
    if (!revisedItems.length) return { success: false, error: 'BILL_MUST_HAVE_AT_LEAST_ONE_ITEM' };

    const subtotal = revisedItems.reduce((sum, item) => sum + item.lineTotal, 0);
    const revision = await this.createRevision({
      sessionId,
      tableNumber: latest.tableNumber,
      tableCode: latest.tableCode,
      items: revisedItems,
      subtotal,
      discountRecords: latest.discountRecords || [],
      waiterId,
      waiterName,
      tenantId: tenantId || latest.tenantId || latest.tenant_id,
      includeServiceCharge: false,
      billingSource: 'WAITER'
    });
    return { success: true, revision };
  }

  /**
   * Mark latest revision recalled by Cashier.
   * STRICT GUARD: Cannot recall if tax invoice is already ISSUED.
   */
  async markRevisionRecalled(sessionId, reason = 'Waiter Item Modification', actorId = 'CASHIER', tenantId = null) {
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) await dg.getCollection('bill_revisions', tenantId);
    const latest = this.getLatestRevisionForSession(sessionId, tenantId);
    if (!latest) return { success: false, error: 'No bill revision found for session' };

    if (latest.invoiceStatus === 'ISSUED' || latest.invoiceNumber) {
      return { success: false, error: 'Cannot recall bill after tax invoice has been issued. Invoice INV is locked.' };
    }

    const updated = {
      ...latest,
      revisionStatus: 'RECALLED',
      revision_status: 'RECALLED',
      status: 'RECALLED',
      recallReason: reason,
      updatedAt: new Date().toISOString()
    };
    if (dg?.authoritativeMode) {
      const saved = await dg.update('bill_revisions', latest.id || latest.revisionId, updated);
      return { success: true, revision: saved || updated };
    }
    const all = offlineStore.getCollection('bill_revisions') || [];
    const idx = all.findIndex(r => r.id === latest.id || r.revisionId === latest.id);
    if (idx >= 0) {
      all[idx] = updated;
      offlineStore.setCollection('bill_revisions', all);
      if (dg?.update) await dg.update('bill_revisions', latest.id || latest.revisionId, updated);
      return { success: true, revision: updated };
    }
    return { success: false, error: 'Revision not found' };
  }

  /**
   * Update revision status upon invoice issuance
   */
  async markRevisionIssued(sessionId, invoiceNumber, tenantId = null) {
    const latest = this.getLatestRevisionForSession(sessionId, tenantId);
    if (!latest) return null;

    const updated = {
      ...latest,
      revisionStatus: 'ACCEPTED', revision_status: 'ACCEPTED',
      invoiceStatus: 'ISSUED', invoice_status: 'ISSUED',
      status: 'ISSUED', invoiceNumber, invoice_number: invoiceNumber,
      updatedAt: new Date().toISOString()
    };
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) {
      return await dg.update('bill_revisions', latest.id || latest.revisionId, updated) || updated;
    }
    const all = offlineStore.getCollection('bill_revisions') || [];
    const idx = all.findIndex(r => r.id === latest.id || r.revisionId === latest.id);
    if (idx >= 0) {
      all[idx] = updated;
      offlineStore.setCollection('bill_revisions', all);
      if (dg?.update) await dg.update('bill_revisions', latest.id || latest.revisionId, updated);
      return updated;
    }
    return null;
  }

  /** Preview the tax totals for an existing revision without mutating it. */
  previewRevisionTax(revision, includeServiceCharge = true, tenantId = null) {
    if (!revision) throw new Error('BILL_REVISION_NOT_FOUND');
    const targetTenantId = this._getTenantId(tenantId || revision.tenantId || revision.tenant_id);
    return taxConfigurationModel.computeBillTax({
      items: this._enrichItemsForTax(revision.items || [], targetTenantId),
      discountRecords: revision.discountRecords || [],
      isIntraState: true,
      tenantId: targetTenantId,
      includeServiceCharge
    });
  }

  /**
   * Update revision status upon payment settlement with explicit settlement verification.
   * Settled amount is verified against payable grand total before setting PAID.
   */
  async markRevisionComplimentary(sessionId, { reason, actorId, actorName, tenantId = null, operationId = null } = {}) {
    const targetTenantId = this._getTenantId(tenantId);
    const cleanReason = String(reason || '').trim();
    if (!sessionId || !cleanReason) throw new Error('A complimentary reason is required.');
    if (!actorId || !actorName) throw new Error('Cashier identity is required to record a complimentary bill.');
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) {
      await dg.getCollection('bill_revisions', targetTenantId);
      await dg.getCollection('table_sessions', targetTenantId);
    }
    const latest = this.getLatestRevisionForSession(sessionId, targetTenantId);
    if (!latest) throw new Error('Bill revision not found.');
    const stableOperationId = operationId || `COMP-${sessionId}-${latest.id || latest.revisionId}`;
    if ((latest.settlementOperationId || latest.settlement_operation_id) === stableOperationId) return latest;
    if (String(latest.invoiceStatus || '').toUpperCase() !== 'ISSUED' || !(latest.invoiceNumber || latest.invoice_number)) {
      throw new Error('Issue the official invoice before marking this bill complimentary.');
    }
    if (latest.paymentStatus === 'PAID' || latest.settlementType === 'COMPLIMENTARY') throw new Error('This bill is already settled.');
    const amount = Number(latest.grandTotal || latest.grand_total || 0);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('Complimentary bill value must be greater than zero.');
    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_anchor_settle_complimentary', {
        p_tenant_id: targetTenantId, p_session_id: sessionId,
        p_revision_id: latest.id || latest.revisionId,
        p_operation_id: stableOperationId, p_amount: amount,
        p_reason: cleanReason, p_actor_id: actorId, p_actor_name: actorName
      });
      const payload = response.data || {};
      if (payload.success !== true || !payload.revision || !payload.session) throw new Error(payload.error || 'COMPLIMENTARY_SETTLEMENT_NOT_CONFIRMED');
      await Promise.all([dg.getCollection('bill_revisions', targetTenantId), dg.getCollection('table_sessions', targetTenantId)]);
      const saved = await dg.getById('bill_revisions', latest.id || latest.revisionId, targetTenantId);
      if (!saved) throw new Error('COMPLIMENTARY_SETTLEMENT_COMMITTED_BUT_NOT_READABLE');
      platformEventBus.publish('complimentary:settled', { sessionId, revisionId: latest.id, amount, reason: cleanReason, actorId, actorName, timestamp: new Date().toISOString(), serverPersisted: true });
      return saved;
    }
    const now = new Date().toISOString();
    const updatedRevision = {
      ...latest,
      settlementType: 'COMPLIMENTARY', settlement_type: 'COMPLIMENTARY',
      complimentaryAmount: amount, complimentary_amount: amount,
      amountCollected: 0, amount_collected: 0,
      complimentaryReason: cleanReason, complimentary_reason: cleanReason,
      complimentaryById: actorId, complimentary_by_id: actorId,
      complimentaryByName: actorName, complimentary_by_name: actorName,
      complimentaryAt: now, complimentary_at: now,
      paymentStatus: 'PAID', payment_status: 'PAID',
      settledAmount: 0, settled_amount: 0, status: 'PAID', updatedAt: now
    };
    if (dg?.authoritativeMode) {
      const savedRevision = await dg.update('bill_revisions', latest.id || latest.revisionId, updatedRevision);
      const session = await dg.getById('table_sessions', sessionId, targetTenantId);
      if (!session) throw new Error('COMPLIMENTARY_REVISION_SAVED_BUT_SESSION_NOT_FOUND');
      await dg.update('table_sessions', session.id || session.sessionId, {
        ...session, billStatus: 'PAID', bill_status: 'PAID', paymentStatus: 'SETTLED',
        settlementType: 'COMPLIMENTARY', settlement_type: 'COMPLIMENTARY',
        complimentaryAmount: amount, amountCollected: 0, status: 'PAYMENT_RECEIVED', updatedAt: now
      });
      platformEventBus.publish('complimentary:settled', { sessionId, revisionId: latest.id, amount, reason: cleanReason, actorId, actorName, timestamp: now, serverPersisted: true });
      return savedRevision || updatedRevision;
    }

    const all = offlineStore.getCollection('bill_revisions') || [];
    const idx = all.findIndex(row => row.id === latest.id || row.revisionId === latest.id);
    if (idx < 0) throw new Error('Bill revision could not be located for settlement.');
    all[idx] = updatedRevision;
    offlineStore.setCollection('bill_revisions', all);
    if (dg?.update) await dg.update('bill_revisions', latest.id || latest.revisionId, updatedRevision);
    const sessions = offlineStore.getCollection('table_sessions', targetTenantId) || offlineStore.getCollection('table_sessions') || [];
    const sIdx = sessions.findIndex(row => row.id === sessionId || row.sessionId === sessionId);
    if (sIdx >= 0) {
      sessions[sIdx] = { ...sessions[sIdx], billStatus: 'PAID', bill_status: 'PAID', paymentStatus: 'SETTLED', settlementType: 'COMPLIMENTARY', settlement_type: 'COMPLIMENTARY', complimentaryAmount: amount, amountCollected: 0, status: 'PAYMENT_RECEIVED', updatedAt: now };
      offlineStore.setCollection('table_sessions', sessions);
      if (dg?.update) await dg.update('table_sessions', sessions[sIdx].id || sessions[sIdx].sessionId, sessions[sIdx]);
    }
    platformEventBus.publish('complimentary:settled', { sessionId, revisionId: latest.id, amount, reason: cleanReason, actorId, actorName, timestamp: now });
    return updatedRevision;
  }

  async markRevisionPaid(sessionId, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) {
      await dg.getCollection('payments', targetTenantId);
      await dg.getCollection('commercial_waivers', targetTenantId);
      await dg.getCollection('bill_revisions', targetTenantId);
      await dg.getCollection('table_sessions', targetTenantId);
    }
    const latest = this.getLatestRevisionForSession(sessionId, targetTenantId);
    if (!latest) return null;

    const allPayments = offlineStore.getCollection('payments', targetTenantId) || offlineStore.getCollection('payments') || [];
    const sessionPayments = allPayments.filter(payment =>
      (payment.sessionId === sessionId || payment.session_id === sessionId)
      && (payment.status === 'SETTLED' || payment.paymentStatus === 'SETTLED')
    );
    const totalSettled = Math.round(sessionPayments.reduce((sum, payment) => sum + (parseFloat(payment.amount) || 0), 0) * 100) / 100;
    const allWaivers = offlineStore.getCollection('commercial_waivers') || [];
    const sessionWaivers = allWaivers.filter(waiver =>
      (waiver.sessionId === sessionId || waiver.session_id === sessionId)
      && (waiver.tenantId || waiver.tenant_id) === targetTenantId
      && String(waiver.status || 'RECORDED').toUpperCase() === 'RECORDED'
    );
    const totalWaived = Math.round(sessionWaivers.reduce((sum, waiver) => sum + (parseFloat(waiver.amount) || 0), 0) * 100) / 100;
    const payableAmount = Math.round(parseFloat(latest.grandTotal || latest.grand_total || 0) * 100) / 100;
    const isFullyPaid = (totalSettled + 0.01) >= payableAmount;
    const isSettledWithWaiver = !isFullyPaid && (totalSettled + totalWaived + 0.01) >= payableAmount && totalWaived > 0;
    const isFinanciallySettled = isFullyPaid || isSettledWithWaiver;
    const paymentStatus = isFullyPaid ? 'PAID' : (isSettledWithWaiver ? 'SETTLED_WITH_WAIVER' : (totalSettled > 0 ? 'PARTIALLY_PAID' : 'UNPAID'));
    const now = new Date().toISOString();
    const updatedRevision = {
      ...latest,
      paymentStatus, payment_status: paymentStatus,
      settledAmount: totalSettled, settled_amount: totalSettled,
      amountCollected: totalSettled, amount_collected: totalSettled,
      waivedAmount: totalWaived, waived_amount: totalWaived,
      outstandingAmount: Math.max(0, Math.round((payableAmount - totalSettled - totalWaived) * 100) / 100),
      settlementType: isSettledWithWaiver ? 'PARTIAL_PAYMENT_PLUS_WAIVER' : (isFullyPaid ? 'PAYMENT' : 'UNSETTLED'),
      status: isFinanciallySettled ? 'PAID' : (totalSettled > 0 ? 'PARTIALLY_PAID' : 'UNPAID'),
      updatedAt: now
    };
    if (dg?.authoritativeMode) {
      const savedRevision = await dg.update('bill_revisions', latest.id || latest.revisionId, updatedRevision);
      if (isFinanciallySettled) {
        const session = await dg.getById('table_sessions', sessionId, targetTenantId);
        if (!session) throw new Error('PAYMENT_RECORDED_BUT_SESSION_NOT_FOUND');
        await dg.update('table_sessions', session.id || session.sessionId, {
          ...session,
          billStatus: 'PAID', bill_status: 'PAID',
          status: 'PAYMENT_RECEIVED',
          paymentStatus: isSettledWithWaiver ? 'SETTLED_WITH_WAIVER' : 'SETTLED',
          settlementType: updatedRevision.settlementType,
          amountCollected: totalSettled, waivedAmount: totalWaived, updatedAt: now
        });
      }
      return savedRevision || updatedRevision;
    }

    const all = (offlineStore.getCollection('bill_revisions') || []).map(row => ({ ...row }));
    const idx = all.findIndex(row => row.id === latest.id || row.revisionId === latest.id);
    if (idx < 0) return null;
    all[idx] = updatedRevision;
    offlineStore.setCollection('bill_revisions', all);
    if (dg?.update) await dg.update('bill_revisions', all[idx].id || all[idx].revisionId, updatedRevision);
    if (isFinanciallySettled) {
      const sessions = (offlineStore.getCollection('table_sessions', targetTenantId) || offlineStore.getCollection('table_sessions') || []).map(row => ({ ...row }));
      const sIdx = sessions.findIndex(row => row.id === sessionId || row.sessionId === sessionId);
      if (sIdx >= 0) {
        sessions[sIdx] = { ...sessions[sIdx], billStatus: 'PAID', bill_status: 'PAID', status: 'PAYMENT_RECEIVED', paymentStatus: isSettledWithWaiver ? 'SETTLED_WITH_WAIVER' : 'SETTLED', settlementType: updatedRevision.settlementType, amountCollected: totalSettled, waivedAmount: totalWaived, updatedAt: now };
        offlineStore.setCollection('table_sessions', sessions);
        if (dg?.update) await dg.update('table_sessions', sessions[sIdx].id || sessions[sIdx].sessionId, sessions[sIdx]);
      }
    }
    return updatedRevision;
  }

  /**
   * Approve a pending discount approval request
   */
  approveDiscount(revisionId, actorName = 'Manager', tenantId = null) {
    const all = offlineStore.getCollection('bill_revisions') || [];
    const idx = all.findIndex(r => r.id === revisionId || r.revisionId === revisionId);
    if (idx >= 0) {
      all[idx].revisionStatus = 'ACCEPTED';
      all[idx].revision_status = 'ACCEPTED';
      all[idx].approvalStatus = 'APPROVED';
      all[idx].approvedBy = actorName;
      all[idx].approvedAt = new Date().toISOString();
      offlineStore.setCollection('bill_revisions', all);

      const dg = this._getDataGateway();
      if (dg) {
        dg.update('bill_revisions', all[idx].id || all[idx].revisionId, all[idx])
          .catch(e => console.warn('[billRevisionModel] Cloud revision discount sync error:', e.message));
      }

      platformEventBus.publish('discount:approved', {
        revisionId,
        sessionId: all[idx].sessionId,
        actorName,
        timestamp: all[idx].approvedAt
      });
      return { success: true, revision: all[idx] };
    }
    return { success: false, error: 'Revision not found' };
  }

  /**
   * Reject a pending discount approval request
   */
  rejectDiscount(revisionId, actorName = 'Manager', tenantId = null) {
    const all = offlineStore.getCollection('bill_revisions') || [];
    const idx = all.findIndex(r => r.id === revisionId || r.revisionId === revisionId);
    if (idx >= 0) {
      all[idx].revisionStatus = 'REJECTED';
      all[idx].approvalStatus = 'REJECTED';
      all[idx].rejectedBy = actorName;
      all[idx].rejectedAt = new Date().toISOString();
      offlineStore.setCollection('bill_revisions', all);

      platformEventBus.publish('discount:rejected', {
        revisionId,
        sessionId: all[idx].sessionId,
        actorName,
        timestamp: all[idx].rejectedAt
      });
      return { success: true, revision: all[idx] };
    }
    return { success: false, error: 'Revision not found' };
  }
}

export const billRevisionModel = new BillRevisionModel();
