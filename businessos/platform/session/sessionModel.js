/**
 * BusinessOS Platform - Session Entity & Persistence (PD-008)
 * Manages operational context: active table sessions, guest counts, notes, dietary tags, and celebration flags.
 * ZERO static mock seed data.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { tableMasterModel } from '../layout/tableMasterModel.js';

class SessionModel {
  constructor() {
    this._initSeedData();
  }

  _initSeedData() {
    if (!offlineStore.getCollection('table_sessions')) {
      offlineStore.setCollection('table_sessions', []);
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
   * Create a new table session (Recommendation 3.1 & PD-008).
   * @param {Object} params { tableNumber, guestCount, assignedWaiterId, guestNotes, dietaryTags, celebrationFlag, tenantId }
   * @returns {Object} Created session
   */
  async createSession({ tableNumber, guestCount = 2, assignedWaiterId, guestNotes = '', dietaryTags = [], celebrationFlag = null, tenantId = null, operationId = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const correlationId = 'CID-' + Math.floor(10000 + Math.random() * 90000);
    const strVal = String(tableNumber || '').trim();
    const digitsOnly = strVal.replace(/\D/g, '');
    const master = tableMasterModel.getTableMaster(tableNumber);
    const tableNum = digitsOnly.length > 0 ? parseInt(digitsOnly, 10) : (master ? master.tableNumber : (typeof tableNumber === 'number' ? tableNumber : 1));
    const tableCode = master ? master.tableCode : (strVal.includes('-') ? strVal : `T-${String(tableNum).padStart(2, '0')}`);
    const randomId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') ? crypto.randomUUID().replace(/-/g, '') : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const sessionId = `sess_${randomId}`;
    const sessionOperationId = operationId || `SESSION-${sessionId}`;
    const now = new Date().toISOString();

    const newSession = {
      id: sessionId,
      sessionId,
      operationId: sessionOperationId,
      tableNumber: tableNum,
      tableId: master ? master.id : `tbl_${tableNum}`,
      tableCode,
      guestCount: parseInt(guestCount) || 2,
      assignedWaiterId: assignedWaiterId || 'emp-waiter',
      status: 'GUESTS_SEATED',
      guestNotes: guestNotes || '',
      dietaryTags: Array.isArray(dietaryTags) ? dietaryTags : [],
      celebrationFlag: celebrationFlag || null,
      createdAt: now,
      lastActivityAt: now,
      tenantId: targetTenantId,
      correlationId
    };

    // Supabase acknowledgement is required before the session is considered open.
    const dg = this._getDataGateway();
    let confirmedSession;
    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_anchor_create_session', {
        p_tenant_id: targetTenantId,
        p_session: newSession,
        p_operation_id: sessionOperationId
      });
      const payload = response.data || {};
      if (payload.success !== true || !payload.session) throw new Error(payload.error || 'SESSION_CREATE_NOT_CONFIRMED');
      confirmedSession = await dg.getById('table_sessions', payload.session.id, targetTenantId);
      if (!confirmedSession) throw new Error('SESSION_COMMITTED_BUT_NOT_READABLE');
    } else if (dg && typeof dg.create === 'function') {
      confirmedSession = await dg.create('table_sessions', newSession);
    } else if (typeof window === 'undefined') {
      offlineStore.appendItem('table_sessions', newSession);
      confirmedSession = newSession;
    } else {
      throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    }
    confirmedSession = confirmedSession || newSession;

    // Publish platform event
    platformEventBus.publish('session:created', {
      sessionId: confirmedSession.id || confirmedSession.sessionId,
      tableNumber: confirmedSession.tableNumber,
      guestCount: confirmedSession.guestCount,
      assignedWaiterId: confirmedSession.assignedWaiterId,
      tenantId: confirmedSession.tenantId,
      correlationId: confirmedSession.correlationId,
      timestamp: confirmedSession.createdAt,
      serverPersisted: true
    });

    return confirmedSession;
  }

  /**
   * Retrieve session by ID
   * @param {string} sessionId 
   * @param {string|null} tenantId 
   * @returns {Object|null}
   */
  getSession(sessionId, tenantId = null) {
    const sessions = this.getAllSessions(tenantId);
    return sessions.find(s => s.id === sessionId || s.sessionId === sessionId) || null;
  }

  /**
   * Retrieve active (non-closed) session for a specific table
   * @param {number|string} tableNumber 
   * @param {string|null} tenantId 
   * @returns {Object|null}
   */
  getActiveSessionForTable(target, tenantId = null) {
    const sessions = this.getAllSessions(tenantId);
    if (target === undefined || target === null) return null;

    const master = tableMasterModel.getTableMaster(target);
    const targetId = master ? master.id : null;
    const targetNum = master ? master.tableNumber : (typeof target === 'number' ? target : parseInt(String(target).replace(/\D/g, ''), 10));
    const targetCode = master ? master.tableCode : String(target).trim().toLowerCase();

    return sessions.find(s => 
      s.status !== 'CLOSED' && (
        (targetId && (s.tableId === targetId || s.table_id === targetId)) ||
        (targetNum && (s.tableNumber === targetNum || s.table_number === targetNum)) ||
        (targetCode && String(s.tableCode || s.table_code || '').toLowerCase() === targetCode.toLowerCase())
      )
    ) || null;
  }

  /**
   * Retrieve all active (non-closed) guest sessions
   * @param {string|null} tenantId 
   * @returns {Array<Object>}
   */
  getActiveSessions(tenantId = null) {
    const sessions = this.getAllSessions(tenantId);
    return sessions.filter(s => s.status !== 'CLOSED');
  }

  /**
   * Retrieve all sessions (reconciled across local store, offline_journal, and Supabase orders)
   * @param {string|null} tenantId 
   * @returns {Array<Object>}
   */
  getAllSessions(tenantId = null) {
    const localList = offlineStore.getCollection('table_sessions') || [];
    const sessionMap = new Map();

    // 1. Seed from local store
    localList.forEach(s => {
      if (s && (s.id || s.sessionId)) {
        sessionMap.set(s.id || s.sessionId, s);
      }
    });

    // 2. Reconcile active sessions from Supabase orders cache
    const dg = this._getDataGateway();
    const dgOrders = dg ? (dg.getCachedCollection('orders', tenantId) || []) : [];
    const localOrders = offlineStore.getCollection('orders', tenantId) || [];
    const allOrders = [...localOrders, ...dgOrders];

    if (!dg?.authoritativeMode) allOrders.forEach(o => {
      const sId = o.sessionId || o.session_id || o.data?.sessionId;
      const tNum = o.tableNumber || o.data?.tableNumber || (o.tableCode ? parseInt(o.tableCode.replace(/\D/g, '')) : null);
      if (sId && tNum && !sessionMap.has(sId) && o.status !== 'CLOSED') {
        sessionMap.set(sId, {
          id: sId,
          sessionId: sId,
          tableNumber: tNum,
          tableId: `tbl_${tNum}`,
          tableCode: o.tableCode || o.data?.tableCode || `T-${String(tNum).padStart(2, '0')}`,
          guestCount: o.guestCount || o.data?.guestCount || 2,
          assignedWaiterId: o.waiterId || o.waiter_id || o.data?.waiterId || 'Staff',
          status: o.status === 'BILL_GENERATED' ? 'BILL_GENERATED' : 'ORDERS_STARTED',
          guestNotes: o.notes || o.data?.guestNotes || '',
          dietaryTags: o.dietaryTags || o.data?.dietaryTags || [],
          celebrationFlag: o.celebrationFlag || o.data?.celebrationFlag || null,
          createdAt: o.createdAt || o.created_at || new Date().toISOString(),
          lastActivityAt: o.updatedAt || o.created_at || new Date().toISOString(),
          tenantId: o.tenantId || o.tenant_id || tenantId || 'tenant_h0qc7wf',
          correlationId: o.correlationId || o.data?.correlationId || `CID-${sId}`
        });
      }
    });

    const allSessions = Array.from(sessionMap.values());
    if (!tenantId) return allSessions;
    return allSessions.filter(s => !s.tenantId || s.tenantId === tenantId);
  }

  /**
   * Update session properties / milestone
   * @param {string} sessionId 
   * @param {Object} updates 
   * @param {string|null} tenantId 
   * @returns {Object|null}
   */
  async updateSession(sessionId, updates, tenantId = null) {
    const dg = this._getDataGateway();
    let existing = null;
    if (dg && typeof dg.getById === 'function') {
      existing = await dg.getById('table_sessions', sessionId, tenantId);
    } else if (typeof window === 'undefined') {
      existing = this.getSession(sessionId, tenantId);
    } else {
      throw new Error('SUPABASE_REQUIRED: session update cannot run without the DataGateway.');
    }
    if (!existing) return null;

    const now = new Date().toISOString();
    const sessionToUpdate = {
      ...existing,
      ...updates,
      version: Number(existing.version || existing.data?.version || 1),
      lastActivityAt: now,
      updatedAt: now
    };

    // Commit to Supabase before updating projections or publishing success.
    if (dg?.authoritativeMode) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await dg.updateSessionAggregate(sessionToUpdate, tenantId || sessionToUpdate.tenantId || sessionToUpdate.tenant_id);
        } catch (error) {
          if (!/SESSION_VERSION_CONFLICT/.test(String(error?.message || error)) || attempt === 2) throw error;
          existing = await dg.getById('table_sessions', sessionId, tenantId);
          if (!existing) throw new Error('SESSION_NOT_FOUND_DURING_CONFLICT_RETRY');
          Object.assign(sessionToUpdate, existing, updates, { version: Number(existing.version || 1), updatedAt: now, lastActivityAt: now });
        }
      }
    }
    if (dg && typeof dg.update === 'function') {
      const saved = await dg.update('table_sessions', existing.id || existing.sessionId || sessionId, sessionToUpdate);
      return saved || sessionToUpdate;
    }

    // Non-browser unit-test harness only.
    const allSessions = offlineStore.getCollection('table_sessions') || [];
    const index = allSessions.findIndex(row => row.id === sessionId || row.sessionId === sessionId);
    if (index >= 0) allSessions[index] = sessionToUpdate;
    else allSessions.push(sessionToUpdate);
    offlineStore.setCollection('table_sessions', allSessions);
    return sessionToUpdate;
  }
}

export const sessionModel = new SessionModel();
