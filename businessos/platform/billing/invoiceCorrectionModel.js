/**
 * Post-issuance invoice correction ledger.
 *
 * Corrections are recorded immediately by the cashier with a mandatory reason.
 * There is deliberately no accountant-review/approval state. Issued invoice and
 * payment source rows remain immutable; a correction is a linked append-only
 * financial record with an audit trail.
 *
 * This model records the correction intent and reconciliation snapshot. It does
 * not itself issue a GST credit note or Maharashtra VAT adjustment document;
 * fiscal-document issuance must be implemented against the applicable tax rules.
 */
import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { calculateSplitInvoiceTotals } from './invoiceModel.js';
import { taxConfigurationModel } from '../accounting/taxConfigurationModel.js';

const money = value => Math.round((Number(value) || 0) * 100) / 100;
const idempotencyKey = value => String(value || '').trim();

class InvoiceCorrectionModel {
  constructor() {
    if (!offlineStore.getCollection('invoice_corrections')) {
      offlineStore.setCollection('invoice_corrections', []);
    }
  }

  _tenantId(provided = null) {
    if (provided) return provided;
    if (typeof sessionStorage !== 'undefined') {
      try {
        const session = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        return session.tenantId || 'tenant_h0qc7wf';
      } catch (_) {}
    }
    return 'tenant_h0qc7wf';
  }

  _dataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
  }

  _normalizeRecord(row) {
    if (!row || typeof row !== 'object') return row;
    const payload = row.data && typeof row.data === 'object' ? row.data : {};
    return {
      ...payload, ...row,
      id: row.id || payload.id,
      tenantId: row.tenantId || row.tenant_id || payload.tenantId || payload.tenant_id,
      sessionId: row.sessionId || row.session_id || payload.sessionId || payload.session_id,
      status: row.status || row.correction_status || payload.status
    };
  }

  getAll(tenantId = null) {
    const tenant = this._tenantId(tenantId);
    return (offlineStore.getCollection('invoice_corrections') || [])
      .map(row => this._normalizeRecord(row))
      .filter(row => (row.tenantId || row.tenant_id) === tenant);
  }

  getForSession(sessionId, tenantId = null) {
    return this.getAll(tenantId)
      .filter(row => row.sessionId === sessionId)
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }

  getById(correctionId, tenantId = null) {
    return this.getAll(tenantId).find(row => row.id === correctionId) || null;
  }

  /**
   * Recalculate the complete corrected bill using Anchor's canonical per-line
   * tax engine. Callers pass the complete original bill lines with corrected
   * unit prices; fiscal classification is retained from each original line.
   */
  previewCorrection({
    items = [], priceChanges = [], discountRecords = [], tenantId = null,
    isIntraState = true, includeServiceCharge = true, config = null
  } = {}) {
    if (!Array.isArray(items) || !items.length) throw new Error('ORIGINAL_INVOICE_ITEMS_REQUIRED');
    if (!config || typeof config !== 'object') throw new Error('ORIGINAL_TAX_CONFIGURATION_SNAPSHOT_REQUIRED');
    const byItem = new Map((Array.isArray(priceChanges) ? priceChanges : []).map(change => [
      String(change.itemId || change.itemCode || ''), Number(change.correctedUnitPrice)
    ]));
    const correctedItems = items.map(item => {
      const key = String(item.itemId || item.itemCode || item.item_id || item.id || '');
      if (!byItem.has(key)) return { ...item };
      const price = Number(byItem.get(key));
      if (!Number.isFinite(price) || price < 0) throw new Error('INVALID_CORRECTED_UNIT_PRICE');
      const quantity = Number(item.quantity || item.qty || 1);
      return { ...item, price, unitPrice: price, lineTotal: money(price * quantity) };
    });
    const original = taxConfigurationModel.computeBillTax({
      items, discountRecords, config, tenantId, isIntraState, includeServiceCharge
    });
    const corrected = taxConfigurationModel.computeBillTax({
      items: correctedItems, discountRecords, config, tenantId, isIntraState, includeServiceCharge
    });
    const originalSections = original.fiscalSections || [];
    const correctedSections = corrected.fiscalSections || [];
    const originalFood = originalSections.find(row => row.section === 'FOOD') || {};
    const originalBar = originalSections.find(row => row.section === 'BAR') || {};
    const correctedFood = correctedSections.find(row => row.section === 'FOOD') || {};
    const correctedBar = correctedSections.find(row => row.section === 'BAR') || {};
    const originalSplit = calculateSplitInvoiceTotals(originalFood, originalBar, original.serviceChargeAmount || 0);
    const correctedSplit = calculateSplitInvoiceTotals(correctedFood, correctedBar, corrected.serviceChargeAmount || 0);
    const taxAdjustments = ['FOOD', 'BAR'].map(section => {
      const before = originalSections.find(row => row.section === section) || {};
      const after = correctedSections.find(row => row.section === section) || {};
      const serviceKey = section === 'FOOD' ? 'foodServiceChargeAmount' : 'barServiceChargeAmount';
      const beforeTaxLines = before.taxLines || [];
      const afterTaxLines = after.taxLines || [];
      const taxTypes = new Set([...beforeTaxLines, ...afterTaxLines].map(line => String(line.type || '')));
      const taxLineAdjustments = Array.from(taxTypes).map(type => {
        const oldLine = beforeTaxLines.find(line => String(line.type || '') === type) || {};
        const newLine = afterTaxLines.find(line => String(line.type || '') === type) || {};
        return { type, rate: Number(newLine.rate ?? oldLine.rate) || 0, amountDelta: money((newLine.amount || 0) - (oldLine.amount || 0)) };
      }).filter(line => line.amountDelta);
      return {
        fiscalClass: section,
        taxableDelta: money((after.taxableAmount || 0) - (before.taxableAmount || 0)),
        taxDelta: money((after.totalTax || 0) - (before.totalTax || 0)),
        serviceChargeDelta: money((correctedSplit[serviceKey] || 0) - (originalSplit[serviceKey] || 0)),
        taxLines: afterTaxLines.map(line => ({ ...line })),
        originalTaxLines: beforeTaxLines.map(line => ({ ...line })),
        taxLineAdjustments
      };
    }).filter(row => row.taxableDelta || row.taxDelta || row.serviceChargeDelta);
    return {
      original, corrected, correctedItems,
      originalGrandTotal: money(original.grandTotal),
      correctedGrandTotal: money(corrected.grandTotal),
      correctionDelta: money(original.grandTotal - corrected.grandTotal),
      taxableDelta: money(corrected.taxableAmount - original.taxableAmount),
      taxDelta: money(corrected.totalTax - original.totalTax),
      serviceChargeDelta: money(corrected.serviceChargeAmount - original.serviceChargeAmount),
      taxAdjustments
    };
  }

  /**
   * Record a correction without an approval queue. The caller must supply the
   * already-calculated fiscal totals and line-level tax snapshot; this method
   * intentionally refuses to guess a GST/VAT rate from a blended bill total.
   */
  submit({
    sessionId, invoiceNumbers = [], reason, notes = '', originalGrandTotal,
    correctedGrandTotal, actualPaidAmount, lineChanges = [], submittedBy,
    submittedByName, tenantId = null, operationId = null, taxAdjustments = [],
    paymentMethod = null, correctionDocumentType = 'PENDING_TAX_RULE_VALIDATION',
    correctionDocuments = [], correctionId = null, deferCloudSync = false
  } = {}) {
    const tenant = this._tenantId(tenantId);
    const key = idempotencyKey(operationId);
    if (!sessionId) throw new Error('A session is required for an invoice correction.');
    if (!Array.isArray(invoiceNumbers) || !invoiceNumbers.length || invoiceNumbers.some(x => !String(x || '').trim())) {
      throw new Error('Link at least one issued invoice.');
    }
    if (!String(reason || '').trim()) throw new Error('A correction reason is required.');
    if (!submittedBy || !submittedByName) throw new Error('A signed-in cashier identity is required.');

    const original = money(originalGrandTotal);
    const corrected = money(correctedGrandTotal);
    const paid = money(actualPaidAmount);
    if (original <= 0 || corrected < 0 || paid < 0) {
      throw new Error('Enter valid original, corrected and received amounts.');
    }
    if (!Array.isArray(lineChanges) || !lineChanges.length) {
      throw new Error('Add at least one item-level correction detail.');
    }
    if (lineChanges.some(change =>
      !String(change.itemName || '').trim()
      || !Number.isFinite(Number(change.quantity)) || Number(change.quantity) <= 0
      || !Number.isFinite(Number(change.originalUnitPrice))
      || !Number.isFinite(Number(change.correctedUnitPrice))
    )) {
      throw new Error('Each correction line needs an item, positive quantity and valid original/corrected prices.');
    }

    const rows = this.getAll(tenant);
    const existing = key && rows.find(row => row.tenantId === tenant && row.operationId === key);
    if (existing) return existing;

    const now = new Date().toISOString();
    const balance = money(corrected - paid);
    const correction = {
      id: correctionId || ('ICN-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)),
      tenantId: tenant, tenant_id: tenant, sessionId,
      invoiceNumbers: [...new Set(invoiceNumbers.map(String))],
      reason: String(reason).trim(), notes: String(notes || '').trim(),
      originalGrandTotal: original, correctedGrandTotal: corrected,
      correctionDelta: money(original - corrected),
      actualPaidAmount: paid,
      balanceAfterCorrection: balance,
      lineChanges: lineChanges.map(change => ({
        itemId: change.itemId || null,
        itemName: String(change.itemName).trim(),
        quantity: Number(change.quantity),
        originalUnitPrice: money(change.originalUnitPrice),
        correctedUnitPrice: money(change.correctedUnitPrice),
        originalLineTotal: money(change.originalLineTotal ?? Number(change.originalUnitPrice) * Number(change.quantity)),
        correctedLineTotal: money(change.correctedLineTotal ?? Number(change.correctedUnitPrice) * Number(change.quantity)),
        taxCategoryCode: change.taxCategoryCode || null,
        fiscalClass: change.fiscalClass || null
      })),
      taxAdjustments: (Array.isArray(taxAdjustments) ? taxAdjustments : []).map(line => ({
        fiscalClass: line.fiscalClass || null,
        taxCategoryCode: line.taxCategoryCode || null,
        taxableDelta: money(line.taxableDelta),
        taxDelta: money(line.taxDelta),
        taxType: line.taxType || (line.fiscalClass === 'BAR' ? 'LIQUOR_VAT' : 'GST'),
        serviceChargeDelta: money(line.serviceChargeDelta),
        taxLines: Array.isArray(line.taxLines) ? line.taxLines.map(taxLine => ({ ...taxLine })) : [],
        originalTaxLines: Array.isArray(line.originalTaxLines) ? line.originalTaxLines.map(taxLine => ({ ...taxLine })) : [],
        taxLineAdjustments: Array.isArray(line.taxLineAdjustments) ? line.taxLineAdjustments.map(taxLine => ({ ...taxLine, amountDelta: money(taxLine.amountDelta) })) : []
      })),
      paymentMethod: paymentMethod ? String(paymentMethod).toUpperCase() : null,
      correctionDocumentType,
      correctionDocuments: Array.isArray(correctionDocuments) ? correctionDocuments.map(doc => ({ ...doc })) : [],
      documentsIssuedAt: correctionDocuments.length ? now : null,
      status: 'RECORDED',
      settlementStatus: Math.abs(balance) <= 0.01
        ? 'MATCHED'
        : (balance > 0 ? 'BALANCE_DUE' : 'CUSTOMER_CREDIT_DUE'),
      submittedBy, submittedByName, submittedAt: now, createdAt: now,
      operationId: key || null,
      audit: [{
        action: 'CORRECTION_RECORDED',
        actorId: submittedBy, actorName: submittedByName, at: now,
        reason: String(reason).trim()
      }]
    };

    offlineStore.appendItem('invoice_corrections', correction);
    if (!deferCloudSync) this._syncToCloud(correction);
    platformEventBus.publish('invoice_correction:recorded', correction);
    return correction;
  }

  async syncToCloudAndConfirm(correction) {
    if (!correction || !correction.id) throw new Error('CORRECTION_RECORD_REQUIRED');
    const dg = this._dataGateway();
    if (!dg || typeof dg.createWithStatus !== 'function') {
      throw new Error('CORRECTION_CLOUD_PERSISTENCE_UNAVAILABLE');
    }
    if (dg.isOnline === false) throw new Error('CORRECTION_CLOUD_PERSISTENCE_REQUIRES_ONLINE_CONNECTION');
    const outcome = await dg.createWithStatus('invoice_corrections', correction);
    if (!outcome || outcome.status !== 'synced') {
      throw new Error('CORRECTION_CLOUD_PERSISTENCE_PENDING: ' +
        (outcome && outcome.error && outcome.error.message ? outcome.error.message : 'Cloud write was queued, not acknowledged'));
    }
    return outcome.record || correction;
  }

  _syncToCloud(correction) {
    const dg = this._dataGateway();
    if (!dg || typeof dg.create !== 'function') return;
    Promise.resolve(dg.create('invoice_corrections', correction))
      .catch(error => console.warn('[invoiceCorrectionModel] Cloud sync queued/failed:', error && error.message));
  }
}

export const invoiceCorrectionModel = new InvoiceCorrectionModel();
