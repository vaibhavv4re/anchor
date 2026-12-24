/**
 * BusinessOS Platform - Offers & Promotions Model (Slice 1)
 *
 * Persistent, tenant-scoped CRUD for offer configurations. Writes are applied
 * locally first (offlineStore collection `offers`) and then pushed through the
 * DataGateway so both cloud (queue-on-offline) and LAN-authoritative (reject
 * when unreachable) paths behave correctly. Time-window evaluation is always
 * delegated to the pure offerEngine.
 */
import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import {
  OFFER_STATUSES,
  normalizeOffer,
  deriveOfferState,
  getActiveOffers as getActiveOffersAt
} from './offerEngine.js';

const COLLECTION = 'offers';

class OfferModel {
  constructor() {
    if (!offlineStore.getCollection(COLLECTION)) {
      offlineStore.setCollection(COLLECTION, []);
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
    return (offlineStore.getCollection(COLLECTION) || [])
      .filter((row) => row && (row.tenantId || row.tenant_id) === tenant);
  }

  getById(id, tenantId = null) {
    if (!id) return null;
    return this.getAll(tenantId).find((row) => row.id === id) || null;
  }

  /**
   * List offers with their derived live state at `now`, running offers first
   * then priority desc / name asc.
   */
  getOffersWithState(tenantId = null, now = new Date()) {
    const rows = this.getAll(tenantId).map((offer) => ({
      offer,
      state: deriveOfferState(offer, now)
    }));
    return rows.sort((a, b) => {
      const activeDiff = Number(b.state.active) - Number(a.state.active);
      if (activeDiff !== 0) return activeDiff;
      const priorityDiff = (Number(b.offer.priority) || 0) - (Number(a.offer.priority) || 0);
      if (priorityDiff !== 0) return priorityDiff;
      return String(a.offer.name || '').localeCompare(String(b.offer.name || ''));
    });
  }

  getActiveOffers(tenantId = null, now = new Date()) {
    return getActiveOffersAt(this.getAll(tenantId), now);
  }

  _assertUniqueCode(code, tenantId, excludeId = null) {
    if (!code) return;
    const clash = this.getAll(tenantId).find((row) =>
      row
      && row.id !== excludeId
      && String(row.status || '').toUpperCase() !== OFFER_STATUSES.ARCHIVED
      && String(row.code || '').trim().toUpperCase() === code
    );
    if (clash) throw new Error('OFFER_CODE_DUPLICATE');
  }

  async _persistLocalAndSync(record, isUpdate) {
    // DataGateway owns the local mirror (its localAdapter wraps the same
    // offlineStore singleton), so never write offlineStore directly here when a
    // gateway is present: that would bypass the LAN split-brain guard.
    const dg = this._dataGateway();
    if (!dg) {
      offlineStore.appendItem(COLLECTION, record);
      return 'local';
    }

    if (isUpdate) {
      if (typeof dg.updateWithStatus === 'function') {
        const res = await dg.updateWithStatus(COLLECTION, record.id, record);
        return (res && res.status) || 'unknown';
      }
      if (typeof dg.update === 'function') {
        await dg.update(COLLECTION, record.id, record);
        return 'synced';
      }
    } else {
      if (typeof dg.createWithStatus === 'function') {
        const res = await dg.createWithStatus(COLLECTION, record);
        return (res && res.status) || 'unknown';
      }
      if (typeof dg.create === 'function') {
        await dg.create(COLLECTION, record);
        return 'synced';
      }
    }

    offlineStore.appendItem(COLLECTION, record);
    return 'local';
  }

  /**
   * Create or update an offer.
   * @returns {Promise<{ record: Object, status: string }>} status is
   *   'synced' | 'queued' | 'local' | 'unknown' as reported by DataGateway.
   */
  async saveOffer(input = {}, { tenantId = null, actor = null } = {}) {
    const tenant = this._tenantId(tenantId);
    const normalized = normalizeOffer(input);
    const existing = normalized.id ? this.getById(normalized.id, tenant) : null;
    const isUpdate = Boolean(existing);
    this._assertUniqueCode(normalized.code, tenant, existing ? existing.id : normalized.id);

    const nowIso = new Date().toISOString();
    const id = (existing && existing.id)
      || normalized.id
      || `offer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const version = existing ? (Number(existing.version) || 1) + 1 : 1;
    const createdAt = existing ? (existing.createdAt || existing.created_at || nowIso) : nowIso;

    const record = {
      ...normalized,
      id,
      tenantId: tenant,
      tenant_id: tenant,
      version,
      createdBy: existing ? (existing.createdBy || actor || null) : (actor || null),
      createdAt,
      created_at: createdAt,
      updatedAt: nowIso,
      updated_at: nowIso
    };

    const status = await this._persistLocalAndSync(record, isUpdate);
    platformEventBus.publish('offers:changed', {
      action: isUpdate ? 'updated' : 'created',
      offerId: id,
      source: 'local'
    });
    return { record, status };
  }

  async setStatus(id, status, { tenantId = null } = {}) {
    const tenant = this._tenantId(tenantId);
    const nextStatus = String(status || '').trim().toUpperCase();
    if (!Object.values(OFFER_STATUSES).includes(nextStatus)) throw new Error('OFFER_STATUS_INVALID');
    const existing = this.getById(id, tenant);
    if (!existing) throw new Error('OFFER_NOT_FOUND');

    const nowIso = new Date().toISOString();
    const record = {
      ...existing,
      status: nextStatus,
      version: (Number(existing.version) || 1) + 1,
      updatedAt: nowIso,
      updated_at: nowIso
    };
    const syncStatus = await this._persistLocalAndSync(record, true);
    platformEventBus.publish('offers:changed', {
      action: 'status',
      offerId: id,
      status: nextStatus,
      source: 'local'
    });
    return { record, status: syncStatus };
  }

  async archiveOffer(id, opts = {}) {
    return this.setStatus(id, OFFER_STATUSES.ARCHIVED, opts);
  }
}

export const offerModel = new OfferModel();
