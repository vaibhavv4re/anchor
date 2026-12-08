/**
 * Post-issuance invoice correction register.
 *
 * Corrections never mutate issued invoice or payment rows. They are append-only
 * requests linked to the original fiscal documents and remain visible for
 * accountant review. This model deliberately does not issue GST credit notes or
 * Maharashtra VAT correction documents: those document rules need accountant-
 * approved jurisdiction-specific handling before a fiscal document is emitted.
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

  getPendingReview(tenantId = null) {
    return this.getAll(tenantId)
      .filter(row => row.reviewStatus === 'ACCOUNTANT_REVIEW_PENDING')
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }

  /**
   * Store a proposed correction without changing any fiscal or payment record.
   * correctedGrandTotal is the accountant/cashier-previewed payable inclusive
   * of tax; this model does not infer GST/VAT from a single blended rate.
   */
  submit({
    sessionId, invoiceNumbers = [], reason, notes = '', originalGrandTotal,
    correctedGrandTotal, actualPaidAmount, lineChanges = [], submittedBy,
    submittedByName, tenantId = null, operationId = null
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
    if (original <= 0 || corrected < 0 || paid < 0) throw new Error('Enter valid original, corrected and received amounts.');
    if (!Array.isArray(lineChanges) || !lineChanges.length) throw new Error('Add at least one item-level correction detail.');

    const rows = offlineStore.getCollection('invoice_corrections') || [];
    const existing = key && rows.find(row => row.tenantId === tenant && row.operationId === key);
    if (existing) return existing;

    const now = new Date().toISOString();
    const correction = {
      id: 'ICN-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      tenantId: tenant, tenant_id: tenant, sessionId,
      invoiceNumbers: [...new Set(invoiceNumbers.map(String))],
      reason: String(reason).trim(), notes: String(notes || '').trim(),
      originalGrandTotal: original, correctedGrandTotal: corrected,
      correctionDelta: money(original - corrected),
      actualPaidAmount: paid,
      balanceAfterCorrection: money(corrected - paid),
      lineChanges: lineChanges.map(change => ({
        itemId: change.itemId || null,
        itemName: String(change.itemName || '').trim(),
        quantity: Number(change.quantity) || 0,
        originalUnitPrice: money(change.originalUnitPrice),
        correctedUnitPrice: money(change.correctedUnitPrice),
        originalLineTotal: money(change.originalLineTotal),
        correctedLineTotal: money(change.correctedLineTotal),
        taxCategoryCode: change.taxCategoryCode || null,
        fiscalClass: change.fiscalClass || null
      })),
      reviewStatus: 'ACCOUNTANT_REVIEW_PENDING',
      settlementStatus: Math.abs(corrected - paid) <= 0.01 ? 'MATCHED' : (paid < corrected ? 'BALANCE_DUE' : 'CUSTOMER_CREDIT_DUE'),
      submittedBy, submittedByName, submittedAt: now, createdAt: now,
      operationId: key || null,
      audit: [{ action: 'SUBMITTED_FOR_ACCOUNTANT_REVIEW', actorId: submittedBy, actorName: submittedByName, at: now }]
    };
    offlineStore.appendItem('invoice_corrections', correction);
    platformEventBus.publish('invoice_correction:submitted', correction);
    return correction;
  }

  markReviewed(correctionId, { reviewerId, reviewerName, notes = '', tenantId = null } = {}) {
    const tenant = this._tenantId(tenantId);
    if (!reviewerId || !reviewerName) throw new Error('A signed-in accountant identity is required.');
    const rows = offlineStore.getCollection('invoice_corrections') || [];
    const index = rows.findIndex(row => row.id === correctionId && row.tenantId === tenant);
    if (index < 0) throw new Error('Correction request not found for this tenant.');
    const current = rows[index];
    if (current.reviewStatus !== 'ACCOUNTANT_REVIEW_PENDING') throw new Error('Only pending corrections can be reviewed.');
    const now = new Date().toISOString();
    const updated = {
      ...current, reviewStatus: 'ACCOUNTANT_REVIEWED',
      reviewedBy: reviewerId, reviewedByName: reviewerName, reviewedAt: now,
      reviewNotes: String(notes || '').trim(),
      audit: [...(current.audit || []), {
        action: 'ACCOUNTANT_REVIEWED', actorId: reviewerId, actorName: reviewerName, at: now,
        notes: String(notes || '').trim()
      }]
    };
    rows[index] = updated;
    offlineStore.setCollection('invoice_corrections', rows);
    platformEventBus.publish('invoice_correction:reviewed', updated);
    return updated;
  }
}

export const invoiceCorrectionModel = new InvoiceCorrectionModel();
