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

  getAll(tenantId = null) {
    const tenant = this._tenantId(tenantId);
    return (offlineStore.getCollection('invoice_corrections') || [])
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
   * Record a correction without an approval queue. The caller must supply the
   * already-calculated fiscal totals and line-level tax snapshot; this method
   * intentionally refuses to guess a GST/VAT rate from a blended bill total.
   */
  submit({
    sessionId, invoiceNumbers = [], reason, notes = '', originalGrandTotal,
    correctedGrandTotal, actualPaidAmount, lineChanges = [], submittedBy,
    submittedByName, tenantId = null, operationId = null, taxAdjustments = [],
    paymentMethod = null, correctionDocumentType = 'PENDING_TAX_RULE_VALIDATION'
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

    const rows = offlineStore.getCollection('invoice_corrections') || [];
    const existing = key && rows.find(row => row.tenantId === tenant && row.operationId === key);
    if (existing) return existing;

    const now = new Date().toISOString();
    const balance = money(corrected - paid);
    const correction = {
      id: 'ICN-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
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
        taxType: line.taxType || null
      })),
      paymentMethod: paymentMethod ? String(paymentMethod).toUpperCase() : null,
      correctionDocumentType,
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
    this._syncToCloud(correction);
    platformEventBus.publish('invoice_correction:recorded', correction);
    return correction;
  }

  _syncToCloud(correction) {
    const dg = this._dataGateway();
    if (!dg || typeof dg.create !== 'function') return;
    Promise.resolve(dg.create('invoice_corrections', correction))
      .catch(error => console.warn('[invoiceCorrectionModel] Cloud sync queued/failed:', error && error.message));
  }
}

export const invoiceCorrectionModel = new InvoiceCorrectionModel();
