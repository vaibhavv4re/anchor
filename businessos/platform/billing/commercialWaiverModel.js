/**
 * Commercial balance-waiver ledger.
 *
 * A waiver is a commercial settlement record only. It never edits issued
 * invoices, payment rows, taxable values, GST or VAT. Every waiver is
 * append-only, tenant-scoped, reasoned and attributed to a cashier.
 */
import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';

const money = value => Math.round((Number(value) || 0) * 100) / 100;

class CommercialWaiverModel {
  constructor() {
    if (!offlineStore.getCollection('commercial_waivers')) {
      offlineStore.setCollection('commercial_waivers', []);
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
    return (offlineStore.getCollection('commercial_waivers') || [])
      .filter(row => (row.tenantId || row.tenant_id) === tenant);
  }

  getForSession(sessionId, tenantId = null) {
    return this.getAll(tenantId).filter(row => row.sessionId === sessionId || row.session_id === sessionId);
  }

  getTotalForSession(sessionId, tenantId = null) {
    return money(this.getForSession(sessionId, tenantId).reduce((sum, row) => sum + Number(row.amount || 0), 0));
  }

  validateWaiver({
    sessionId, amount, reason, cashierId, cashierName,
    tenantId = null, additionalCollection = 0
  } = {}) {
    const tenant = this._tenantId(tenantId);
    const value = money(amount);
    const cleanReason = String(reason || '').trim();
    if (!sessionId) throw new Error('WAIVER_SESSION_REQUIRED');
    if (!Number.isFinite(value) || value <= 0) throw new Error('WAIVER_AMOUNT_MUST_BE_POSITIVE');
    if (!cleanReason) throw new Error('WAIVER_REASON_REQUIRED');
    if (!cashierId || !cashierName) throw new Error('WAIVER_CASHIER_REQUIRED');

    const payments = (offlineStore.getCollection('payments') || []).filter(row =>
      (row.sessionId === sessionId || row.session_id === sessionId)
      && (row.tenantId || row.tenant_id) === tenant
      && (row.status === 'SETTLED' || row.paymentStatus === 'SETTLED')
    );
    const revisions = (offlineStore.getCollection('bill_revisions') || []).filter(row =>
      (row.sessionId === sessionId || row.session_id === sessionId)
      && (row.tenantId || row.tenant_id) === tenant
    ).sort((a, b) => Number(a.revisionNumber || a.revision_number || 0) - Number(b.revisionNumber || b.revision_number || 0));
    const latest = revisions[revisions.length - 1];
    if (!latest) throw new Error('WAIVER_BILL_REVISION_NOT_FOUND');
    if (String(latest.invoiceStatus || latest.invoice_status || '').toUpperCase() !== 'ISSUED'
      && !(latest.invoiceNumber || latest.invoice_number)) {
      throw new Error('WAIVER_REQUIRES_ISSUED_INVOICE');
    }
    const billTotal = money(latest.grandTotal || latest.grand_total);
    const collected = money(payments.reduce((sum, row) => sum + Number(row.amount || 0), 0) + money(additionalCollection));
    const waived = this.getTotalForSession(sessionId, tenant);
    const remaining = money(billTotal - collected - waived);
    if (value > remaining + 0.01) throw new Error('WAIVER_EXCEEDS_OUTSTANDING_BALANCE');
    if (remaining <= 0.01) throw new Error('BILL_ALREADY_SETTLED');
    return { tenantId: tenant, amount: value, remainingAfterCollection: remaining, revision: latest };
  }

  async recordWaiver({
    sessionId, amount, reason, invoiceNumbers = [], billNumber = null,
    cashierId, cashierName, tenantId = null, operationId = null
  } = {}) {
    const tenant = this._tenantId(tenantId);
    const value = money(amount);
    const cleanReason = String(reason || '').trim();
    const dg = this._dataGateway();
    if (dg?.authoritativeMode) {
      await Promise.all([
        dg.getCollection('commercial_waivers', tenant),
        dg.getCollection('payments', tenant),
        dg.getCollection('bill_revisions', tenant)
      ]);
    }
    const rows = this.getAll(tenant);
    if (operationId) {
      const existing = rows.find(row => row.operationId === operationId || row.data?.operationId === operationId);
      if (existing) return existing;
    }
    this.validateWaiver({ sessionId, amount: value, reason: cleanReason, cashierId, cashierName, tenantId: tenant });

    const now = new Date().toISOString();
    const id = 'WVR-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const record = {
      id, waiverId: id, tenantId: tenant, tenant_id: tenant,
      sessionId, session_id: sessionId, billNumber,
      invoiceNumbers: [...new Set(invoiceNumbers.filter(Boolean).map(String))],
      amount: value, reason: cleanReason,
      cashierId, cashier_id: cashierId, cashierName, cashier_name: cashierName,
      status: 'RECORDED', operationId: operationId || id,
      createdAt: now, created_at: now
    };
    let saved = record;
    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_anchor_record_commercial_waiver', {
        p_tenant_id: tenant, p_session_id: sessionId,
        p_operation_id: record.operationId, p_payload: record
      });
      const payload = response.data || {};
      if (payload.success !== true || !payload.waiver || !payload.revision || !payload.session) {
        throw new Error(payload.error || 'COMMERCIAL_WAIVER_NOT_CONFIRMED');
      }
      await Promise.all([
        dg.getCollection('commercial_waivers', tenant),
        dg.getCollection('bill_revisions', tenant),
        dg.getCollection('table_sessions', tenant)
      ]);
      saved = this.getAll(tenant).find(row => row.id === payload.waiver.id || row.operationId === record.operationId || row.data?.operationId === record.operationId) || payload.waiver;
    } else {
      offlineStore.appendItem('commercial_waivers', record);
      if (dg?.create) await dg.create('commercial_waivers', record);
    }
    platformEventBus.publish('commercial_waiver:recorded', { ...saved, serverPersisted: !!dg?.authoritativeMode });
    return saved;
  }
}

export const commercialWaiverModel = new CommercialWaiverModel();
