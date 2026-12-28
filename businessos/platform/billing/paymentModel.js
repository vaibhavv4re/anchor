/**
 * BusinessOS Platform - Immutable Payment Ledger Engine (PD-010 & PD-012)
 * Manages immutable payment transaction records (CASH, UPI, CARD) linked to issued GST Tax Invoices.
 * Syncs directly to Supabase DataGateway 'payments' table and 'offline_journal'.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { billRevisionModel } from './billRevisionModel.js';
import { invoiceModel } from './invoiceModel.js';
import { cashRegisterModel } from '../retail/cashRegisterModel.js';
import { runtimeConfig } from '../cloud/runtimeConfig.js';

class PaymentModel {
  constructor() {
    this._initSeedData();
  }

  _initSeedData() {
    if (!offlineStore.getCollection('payments')) {
      offlineStore.setCollection('payments', []);
    }
  }

  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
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
   * Helper delegation to invoiceModel for sequence generator
   */
  generateNextInvoiceNumber(tenantId = null) {
    const seq = invoiceModel.generateNextInvoiceSequence('POS', tenantId);
    return seq.invoiceNumber;
  }

  /**
   * Retrieve all payment records for tenant
   */
  getAllPayments(tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const all = offlineStore.getCollection('payments') || [];
    return all.filter(p => !targetTenantId || p.tenantId === targetTenantId || p.tenant_id === targetTenantId);
  }

  /**
   * Retrieve settled payment records for tenant
   */
  getSettledPayments(tenantId = null) {
    const all = this.getAllPayments(tenantId);
    return all.filter(p => p.status === 'SETTLED' || !p.status);
  }

  /**
   * Retrieve payment record for session
   */
  getPaymentsForSession(sessionId, tenantId = null) {
    const payments = this.getAllPayments(tenantId);
    return payments.filter(p => (p.sessionId === sessionId || p.session_id === sessionId) && (p.status === 'SETTLED' || !p.status));
  }

  getPaymentForSession(sessionId, tenantId = null) {
    return this.getPaymentsForSession(sessionId, tenantId)[0] || null;
  }

  /**
   * Record a set of payment methods against one invoice settlement. Each tender
   * remains an immutable ledger row and is independently posted to the cash drawer.
   */
  async recordPaymentBatch({ sessionId, invoiceNumber = null, entries = [], expectedAmount, receivedBy = 'emp-cashier', receivedByName = 'Cashier', tenantId = null, settlementId = null }) {
    const allowedMethods = ['CASH', 'UPI', 'CARD'];
    const normalized = (Array.isArray(entries) ? entries : []).map(entry => ({
      paymentMethod: String(entry.paymentMethod || '').toUpperCase(),
      amount: Number(entry.amount),
      referenceNo: String(entry.referenceNo || '').trim()
    }));
    const expected = Number(expectedAmount);
    const total = normalized.reduce((sum, entry) => sum + (Number.isFinite(entry.amount) ? entry.amount : 0), 0);
    if (!sessionId || !normalized.length) throw new Error('Add at least one payment method.');
    if (normalized.some(entry => !allowedMethods.includes(entry.paymentMethod) || !Number.isFinite(entry.amount) || entry.amount <= 0)) {
      throw new Error('Each payment must have a valid method and an amount greater than zero.');
    }
    if (!Number.isFinite(expected) || expected <= 0 || total > expected + 0.01 || total <= 0) {
      throw new Error(`Payment allocation must be greater than zero and cannot exceed the outstanding amount of ₹${expected.toFixed(2)}.`);
    }

    const groupId = settlementId || `SET-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const records = [];
    for (const [index, entry] of normalized.entries()) {
      records.push(await this.recordPayment({
      sessionId,
      invoiceNumber,
      amount: Math.round(entry.amount * 100) / 100,
      paymentMethod: entry.paymentMethod,
      referenceNo: entry.referenceNo,
      receivedBy,
      receivedByName,
      tenantId,
      settlementId: groupId,
      correlationId: `${groupId}-${index + 1}`,
      operationId: `${groupId}-${index + 1}`
      }));
    }
    return records;
  }

  /**
   * Alias for recordPayment
   */
  createPayment(params) {
    return this.recordPayment(params);
  }

  /**
   * Record an immutable payment transaction record (PAY-2026-XXXX).
   * @param {Object} params { sessionId, billNumber, revisionNumber, invoiceNumber, amount, paymentMethod, referenceNo, receivedBy, receivedByName, tenantId, correlationId, settlementId }
   * @returns {Object} Payment Record
   */
  async recordPayment({ sessionId, billNumber = null, revisionNumber = null, invoiceNumber = null, amount, paymentMethod = 'CASH', referenceNo = '', receivedBy = 'emp-cashier', receivedByName = 'Cashier', tenantId = null, correlationId = null, operationId = null, settlementId = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) {
      await dg.getCollection('invoices', targetTenantId);
      await dg.getCollection('bill_revisions', targetTenantId);
      await dg.getCollection('payments', targetTenantId);
    }

    const cid = correlationId || operationId || 'PAY-' + (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
    const opId = operationId || cid;
    if (!dg?.authoritativeMode && dg && typeof dg.isOperationProcessed === 'function' && dg.isOperationProcessed(opId)) {
      const existingPayment = this.getAllPayments(targetTenantId).find(p => p.correlationId === cid);
      if (existingPayment) return existingPayment;
    }
    if (!dg?.authoritativeMode && dg && typeof dg.markOperationProcessed === 'function') {
      dg.markOperationProcessed(opId);
    }
    
    // Ensure Tax Invoice is issued via invoiceModel if not provided
    let issuedInvoiceNo = invoiceNumber;
    if (!issuedInvoiceNo) {
      const invRecord = await invoiceModel.issueInvoice({
        sessionId,
        cashierId: receivedBy,
        cashierName: receivedByName,
        tenantId: targetTenantId,
        correlationId: cid
      });
      issuedInvoiceNo = invRecord.invoiceNumber;
    }

    const sessionInvoiceRecords = invoiceModel.getAllInvoicesForSession(sessionId, targetTenantId);
    const invoiceNumbers = Array.from(new Set([
      ...sessionInvoiceRecords.map(invoice => invoice.invoiceNumber || invoice.invoice_number),
      issuedInvoiceNo
    ].filter(Boolean)));
    const sessionSettlement = sessionInvoiceRecords.find(invoice => invoice.settlementId || invoice.correlationId) || {};
    const effectiveSettlementId = settlementId || sessionSettlement.settlementId || sessionSettlement.correlationId || cid;
    const latestRevision = billRevisionModel.getLatestRevisionForSession(sessionId, targetTenantId);
    const paymentsCount = this.getAllPayments(targetTenantId).length;
    const now = new Date();
    const year = now.getFullYear();
    const paymentId = `PAY-${year}-${String(1001 + paymentsCount).padStart(4, '0')}`;

    const paymentRecord = {
      id: paymentId,
      paymentId,
      tenantId: targetTenantId,
      tenant_id: targetTenantId,
      sessionId,
      session_id: sessionId,
      tableNumber: latestRevision ? latestRevision.tableNumber : 1,
      tableCode: latestRevision ? latestRevision.tableCode : 'T-01',
      billNumber: billNumber || (latestRevision ? latestRevision.billNumber : `BILL-${year}-${Math.floor(1000 + Math.random() * 9000)}`),
      billRevision: revisionNumber || (latestRevision ? latestRevision.revisionNumber : 1),
      invoiceNumber: issuedInvoiceNo,
      invoice_number: issuedInvoiceNo,
      // A mixed Food/Bar settlement has multiple fiscal documents but one
      // collection. Keep the legacy primary invoice fields while explicitly
      // linking every document to this immutable payment row.
      invoiceNumbers,
      invoice_numbers: invoiceNumbers,
      amount: parseFloat(amount || (latestRevision ? latestRevision.grandTotal : 0)) || 0,
      paymentMethod: (paymentMethod || 'CASH').toUpperCase(),
      payment_method: (paymentMethod || 'CASH').toUpperCase(),
      referenceNo: referenceNo || '',
      reference_no: referenceNo || '',
      status: 'SETTLED',
      receivedBy: receivedBy || 'emp-cashier',
      receivedByName: receivedByName || 'Cashier',
      receivedAt: now.toISOString(),
      createdAt: now.toISOString(),
      correlationId: cid,
      settlementId: effectiveSettlementId
    };

    if (dg?.authoritativeMode) {
      paymentRecord.revisionId = latestRevision?.id || latestRevision?.revisionId || null;
      const response = await dg.rpc('rpc_anchor_settle_payment', {
        p_tenant_id: targetTenantId,
        p_session_id: sessionId,
        p_invoice_number: issuedInvoiceNo,
        p_amount: paymentRecord.amount,
        p_payment_method: paymentRecord.paymentMethod,
        p_correlation_id: cid,
        p_payload: paymentRecord
      });
      const data = response.data || {};
      const paymentIdFromServer = data.payment?.id || data.payment?.paymentId || data.id || data.paymentId;
      if (data.success !== true || !paymentIdFromServer) throw new Error(data.error || 'PAYMENT_NOT_CONFIRMED_BY_SUPABASE');
      await Promise.all([
        dg.getCollection('payments', targetTenantId),
        dg.getCollection('bill_revisions', targetTenantId),
        dg.getCollection('table_sessions', targetTenantId),
        dg.getCollection('register_transactions', targetTenantId)
      ]);
      const savedPayment = this.getAllPayments(targetTenantId).find(row =>
        row.id === paymentIdFromServer || row.correlationId === cid || row.correlation_id === cid);
      if (!savedPayment) throw new Error('PAYMENT_COMMITTED_BUT_NOT_READABLE');
      await cashRegisterModel.registerSaleAuthoritative({
        tenantId: targetTenantId, businessUnit: 'RESTAURANT', registerId: 'CASHIER-01',
        amount: savedPayment.amount, paymentMethod: savedPayment.paymentMethod || savedPayment.payment_method,
        referenceType: 'INVOICE', referenceId: issuedInvoiceNo, correlationId: cid,
        performedBy: savedPayment.receivedByName || receivedByName
      });
      platformEventBus.publish('payment:recorded', {
        paymentId: savedPayment.id, sessionId, invoiceNumber: issuedInvoiceNo, invoiceNumbers,
        amount: savedPayment.amount, paymentMethod: savedPayment.paymentMethod || savedPayment.payment_method,
        settlementId: effectiveSettlementId, receivedByName,
        tableNumber: savedPayment.tableNumber, correlationId: cid,
        timestamp: savedPayment.receivedAt || savedPayment.createdAt, serverPersisted: true
      });
      return savedPayment;
    }

    // 1. Write to local offline store
    offlineStore.appendItem('payments', paymentRecord);

    // 2. Mark latest bill revision as PAID
    billRevisionModel.markRevisionPaid(sessionId, targetTenantId);

    // 3. Sync to Supabase offline_journal and payments table.
    //    Stage 1C: when server writes are enabled the ledger insert runs as a
    //    SECURITY DEFINER RPC (idempotent on correlation_id, tenant bound by the
    //    JWT). Otherwise the original anon-REST create flow is preserved.
    this._syncPaymentToCloud(dg, paymentRecord, paymentId, targetTenantId, cid, now.toISOString());

    // 3b. Mirror into the CASHIER-01 cash drawer so end-of-day reconciliation
    //     sees restaurant cash the same way retail sales populate RETAIL-01.
    //     No-op when the register is not OPEN; idempotent on the payment
    //     correlationId, so a replayed settlement never double-books the till.
    try {
      cashRegisterModel.registerSale({
        tenantId: targetTenantId,
        businessUnit: 'RESTAURANT',
        registerId: 'CASHIER-01',
        amount: paymentRecord.amount,
        paymentMethod: paymentRecord.paymentMethod,
        referenceType: 'INVOICE',
        referenceId: issuedInvoiceNo,
        correlationId: cid,
        performedBy: paymentRecord.receivedByName
      });
    } catch (e) {
      console.warn('[paymentModel] Register drawer posting skipped:', e.message);
    }

    // 4. Publish platform event
    platformEventBus.publish('payment:recorded', {
      paymentId,
      sessionId,
      invoiceNumber: issuedInvoiceNo,
      invoiceNumbers,
      amount: paymentRecord.amount,
      paymentMethod: paymentRecord.paymentMethod,
      settlementId: paymentRecord.settlementId,
      receivedByName,
      tableNumber: paymentRecord.tableNumber,
      correlationId: cid,
      timestamp: now.toISOString()
    });

    return paymentRecord;
  }

  /**
   * Append a reversal of the previously recorded tenders and a replacement
   * collection for a post-issuance correction. Original payment rows are never
   * edited/deleted. Negative REVERSAL rows and positive CORRECTED_COLLECTION
   * rows make the session's net collected amount equal the cash actually taken.
   *
   * This operation is idempotent by correctionId and deliberately does not call
   * markRevisionPaid(): invoice correction owns the settlement reconciliation.
   */
  recordCorrectionSettlement({
    correctionId, sessionId, invoiceNumber = null, originalPayments = [],
    actualEntries = [], receivedBy, receivedByName, tenantId = null, reason = '', deferCloudSync = false
  } = {}) {
    const targetTenantId = this._getTenantId(tenantId);
    if (!correctionId || !sessionId || !receivedBy || !receivedByName) {
      throw new Error('CORRECTION_SETTLEMENT_CONTEXT_REQUIRED');
    }
    const existing = this.getAllPayments(targetTenantId)
      .filter(row => (row.correctionId || row.correction_id) === correctionId);
    const allowed = ['CASH', 'UPI', 'CARD'];
    const actual = (Array.isArray(actualEntries) ? actualEntries : []).map(entry => ({
      paymentMethod: String(entry.paymentMethod || '').toUpperCase(),
      amount: Math.round((Number(entry.amount) || 0) * 100) / 100,
      referenceNo: String(entry.referenceNo || '')
    }));
    if (actual.some(entry => !allowed.includes(entry.paymentMethod) || entry.amount <= 0)) {
      throw new Error('INVALID_CORRECTED_COLLECTION');
    }
    const originals = (Array.isArray(originalPayments) ? originalPayments : [])
      .filter(row => row && (row.status === 'SETTLED' || !row.status)
        && !(row.correctionId || row.correction_id) && Number(row.amount) > 0);
    if (!existing.length && !originals.length) throw new Error('ORIGINAL_SETTLED_PAYMENTS_NOT_FOUND');
    if (originals.some(row => !allowed.includes(String(row.paymentMethod || row.payment_method || '').toUpperCase()))) {
      throw new Error('UNKNOWN_ORIGINAL_PAYMENT_TENDER');
    }

    const now = new Date().toISOString();
    const makeRow = (source, entryType, amount, method, referenceNo, index) => {
      const id = 'PAY-CORR-' + String(correctionId).replace(/[^a-zA-Z0-9]/g, '').slice(-18) + '-' + index;
      return {
        id, paymentId: id, tenantId: targetTenantId, tenant_id: targetTenantId,
        sessionId, session_id: sessionId, invoiceNumber, invoice_number: invoiceNumber,
        amount: Math.round(amount * 100) / 100,
        paymentMethod: method, payment_method: method,
        referenceNo: referenceNo || '', reference_no: referenceNo || '',
        status: 'SETTLED', entryType, entry_type: entryType,
        correctionId, correction_id: correctionId,
        reversesPaymentId: source && (source.id || source.paymentId) || null,
        reverses_payment_id: source && (source.id || source.paymentId) || null,
        reason: String(reason || 'Post-issuance invoice correction'),
        receivedBy, receivedByName, receivedAt: now, createdAt: now,
        correlationId: id, settlementId: correctionId
      };
    };

    let rows = existing;
    if (!existing.length) {
      rows = [];
      let index = 1;
      originals.forEach(source => rows.push(makeRow(
        source, 'CORRECTION_REVERSAL', -Math.abs(Number(source.amount)),
        String(source.paymentMethod || source.payment_method || 'CASH').toUpperCase(),
        source.referenceNo || source.reference_no, index++
      )));
      actual.forEach(entry => rows.push(makeRow(
        null, 'CORRECTED_COLLECTION', entry.amount, entry.paymentMethod, entry.referenceNo, index++
      )));

      // Refuse to append the payment ledger if a non-zero till adjustment
      // cannot be posted. This avoids a half-recorded correction when the
      // cashier register is closed.
      const plannedNetByMethod = new Map();
      rows.forEach(row => {
        const method = String(row.paymentMethod || row.payment_method || 'CASH').toUpperCase();
        plannedNetByMethod.set(method, Math.round(((plannedNetByMethod.get(method) || 0) + Number(row.amount)) * 100) / 100);
      });
      const requiresTillPosting = Array.from(plannedNetByMethod.values()).some(amount => Math.abs(amount) >= 0.01);
      if (requiresTillPosting && !cashRegisterModel.getCurrentRegister(targetTenantId, 'CASHIER-01', 'RESTAURANT')) {
        throw new Error('CORRECTION_REGISTER_NOT_OPEN');
      }

      const all = offlineStore.getCollection('payments') || [];
      offlineStore.setCollection('payments', all.concat(rows));
      const dg = this._getDataGateway();
      if (!deferCloudSync && dg && typeof dg.create === 'function') {
        rows.forEach(row => Promise.resolve(dg.create('payments', row)).catch(error =>
          console.warn('[paymentModel] Correction ledger sync queued/failed:', error && error.message)));
      }
    }

    // Till receives only the signed net delta per tender. This is a ledger
    // adjustment, not a physical refund. Correlation IDs make retries safe.
    const netByMethod = new Map();
    rows.forEach(row => {
      const method = String(row.paymentMethod || row.payment_method || 'CASH').toUpperCase();
      netByMethod.set(method, Math.round(((netByMethod.get(method) || 0) + Number(row.amount)) * 100) / 100);
    });
    netByMethod.forEach((amount, method) => {
      if (Math.abs(amount) < 0.01) return;
      const adjustment = cashRegisterModel.registerCorrectionAdjustment({
        tenantId: targetTenantId, businessUnit: 'RESTAURANT', registerId: 'CASHIER-01',
        amount, paymentMethod: method, correctionId,
        correlationId: correctionId + '-TILL-' + method,
        performedBy: receivedByName, reason, deferCloudSync
      });
      if (!adjustment) throw new Error('CORRECTION_REGISTER_NOT_OPEN');
    });
    platformEventBus.publish('payment:correction_recorded', {
      correctionId, sessionId, invoiceNumber, entries: rows, timestamp: now
    });
    return rows;
  }

  async recordCorrectionSettlementAndSync(params = {}) {
    const rows = this.recordCorrectionSettlement({ ...params, deferCloudSync: true });
    const dg = this._getDataGateway();
    if (!dg || typeof dg.createWithStatus !== 'function' || dg.isOnline === false) {
      throw new Error('CORRECTION_SETTLEMENT_CLOUD_SYNC_UNAVAILABLE');
    }
    for (const row of rows) {
      const outcome = await dg.createWithStatus('payments', row);
      if (!outcome || outcome.status !== 'synced') {
        throw new Error('CORRECTION_PAYMENT_SYNC_PENDING: ' +
          (outcome && outcome.error && outcome.error.message ? outcome.error.message : 'Payment ledger write was queued'));
      }
    }
    const correctionId = params.correctionId;
    const registerRows = (offlineStore.getCollection('register_transactions') || []).filter(row => {
      const tenant = row.tenantId || row.tenant_id;
      const correlation = row.correlationId || row.correlation_id || '';
      return tenant === this._getTenantId(params.tenantId)
        && String(correlation).startsWith(String(correctionId) + '-TILL-');
    });
    for (const row of registerRows) {
      const outcome = await dg.createWithStatus('register_transactions', row);
      if (!outcome || outcome.status !== 'synced') {
        throw new Error('CORRECTION_TILL_SYNC_PENDING: ' +
          (outcome && outcome.error && outcome.error.message ? outcome.error.message : 'Till adjustment write was queued'));
      }
    }
    return rows;
  }

  /**
   * Stage 1C cloud persistence for a payment. Mirrors invoiceModel: RPC when
   * server writes are enabled + online, else fall back to the prior dg.create
   * flow (payments row + SYNCED journal). Fire-and-forget to keep recordPayment
   * synchronous for UI callers.
   */
  _syncPaymentToCloud(dg, paymentRecord, paymentId, targetTenantId, cid, nowIso) {
    const useServer = runtimeConfig.isServerWritesEnabled()
      && dg
      && typeof dg.rpc === 'function'
      && typeof dg.isOnline !== 'undefined' && dg.isOnline;

    const fallbackCreate = () => {
      if (!dg || typeof dg.create !== 'function') return;
      // Let DataGateway own the cloud write. create() never rejects: on failure
      // or when offline it enqueues a QUEUED offline_journal job and schedules a
      // flush. We therefore only append the SYNCED audit row once we can confirm
      // no QUEUED job was left behind for this payment (i.e. the row landed).
      Promise.resolve(dg.create('payments', paymentRecord))
        .then(() => {
          if (this._hasPendingSyncedCandidate('payments', cid, paymentRecord)) {
            // DataGateway is retrying via its QUEUED job — do NOT pre-mark SYNCED.
            return;
          }
          const journalEntry = {
            job_id: 'job_' + paymentId,
            job_type: 'PAYMENT_RECORDED',
            tenant_id: targetTenantId,
            entity_name: 'payments',
            payload: paymentRecord,
            device_id: typeof navigator !== 'undefined' ? navigator.userAgent.substring(0, 30) : 'POS-TERMINAL-01',
            actor: paymentRecord.receivedByName,
            correlation_id: cid,
            sync_state: 'SYNCED',
            created_at: nowIso
          };
          return dg.create('offline_journal', journalEntry);
        })
        .catch(e => console.warn('[paymentModel] Cloud payment sync error:', e.message));
    };

    if (!useServer) {
      fallbackCreate();
      return;
    }

    dg.rpc('rpc_record_payment', {
      p_tenant_id: targetTenantId,
      p_session_id: paymentRecord.sessionId,
      p_invoice_number: paymentRecord.invoiceNumber,
      p_amount: paymentRecord.amount,
      p_payment_method: paymentRecord.paymentMethod,
      p_correlation_id: cid,
      p_payload: paymentRecord
    }).then(res => {
      const data = res && res.success && res.data ? (res.data[0] || res.data) : null;
      if (!data || !data.id) {
        throw new Error((res && res.error) || 'RPC_RECORD_PAYMENT_EMPTY');
      }
      // Reconcile the server-minted payment id back into the local record.
      const list = (offlineStore.getCollection('payments') || []).map(p =>
        (p.id === paymentId || p.paymentId === paymentId) ? { ...p, id: data.id, paymentId: data.id } : p
      );
      offlineStore.setCollection('payments', list);
    }).catch(err => {
      console.warn('[paymentModel] rpc_record_payment failed, falling back to REST create:', err.message);
      fallbackCreate();
    });
  }

  /**
   * Detect whether DataGateway left an unsynced (QUEUED/PENDING/ERROR) job for
   * this entity+correlation, meaning the cloud write has NOT yet been confirmed
   * and the manual SYNCED audit row must be suppressed. Tolerates both the
   * camelCase (offlineJournal) and snake_case (manual) journal shapes.
   */
  _hasPendingSyncedCandidate(entityName, cid, record) {
    const list = offlineStore.getCollection('offline_journal') || [];
    return list.some(j => {
      const entity = j.entityName || j.entity_name;
      if (entity !== entityName) return false;
      const state = j.syncState || j.sync_state || 'QUEUED';
      if (state !== 'QUEUED' && state !== 'PENDING' && state !== 'ERROR') return false;
      const p = j.payload || {};
      const jobCid = p.correlationId || j.correlationId || j.correlation_id;
      return (cid && jobCid === cid) || (record && p.id === record.id);
    });
  }
}

export const paymentModel = new PaymentModel();
