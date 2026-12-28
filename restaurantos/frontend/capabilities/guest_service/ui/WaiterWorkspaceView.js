/**
 * Capability Group 3 & 4 — Waiter Operational Workspace Composition Root
 * Dedicated, touch-first workspace for Waiters & Floor Service Staff (PD-008 & PD-010).
 * Features:
 * - Default landing view: 🪑 Live Floor & Tables (zero admin/kitchen clutter).
 * - Real-time Kitchen Ready Alert ticker listening to KDS ticket status changes.
 * - Table-First Navigation: Floor & Tables, Service & Pickup, My Active Tables, POS Menu, Timesheet.
 * - Every service item resolves directly to its Table Session (ActiveSessionView).
 * - Sourced 100% live from DataGateway / Supabase orders & tables.
 */

import { tableProjectionService } from '../../../../../businessos/platform/table_state/tableProjectionService.js';
import { compareTableSequence } from '../../../../../businessos/platform/layout/tableMasterModel.js';
import { tableStateMachine } from '../../../../../businessos/platform/table_state/tableStateMachine.js';
import { sessionModel } from '../../../../../businessos/platform/session/sessionModel.js';
import { sessionProjectionService } from '../../../../../businessos/platform/session/sessionProjectionService.js';
import { orderModel } from '../../../../../businessos/platform/ordering/orderModel.js';
import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';
import { FloorViewerView } from '../../restaurant_layout/ui/FloorViewerView.js';
import { ActiveSessionView } from './ActiveSessionView.js';
import { MenuBrowserView } from '../../order_management/ui/MenuBrowserView.js';
import { AttendanceView } from '../../attendance/ui/AttendanceView.js';
import { ActiveOrdersWidget } from '../../order_management/ui/ActiveOrdersWidget.js';
import { toastNotificationManager } from './ToastNotificationManager.js';
import { offlineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { tableMasterModel } from '../../../../../businessos/platform/layout/tableMasterModel.js';
import { diningAreaModel } from '../../../../../businessos/platform/layout/diningAreaModel.js';
import { OrderBuilderDrawer } from '../../order_management/ui/OrderBuilderDrawer.js';
import { OrderReviewModal } from '../../order_management/ui/OrderReviewModal.js';


export class WaiterWorkspaceView {
  constructor(deps = {}) {
    this.dataGateway = deps.dataGateway || (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform ? window.__APP__.platform.dataGateway : null);
    this.authEngine = deps.authEngine || null;
    this.platformEventBus = deps.platformEventBus || platformEventBus;
    this.toastManager = toastNotificationManager;

    this.activeSubView = 'floor'; // Default landing view: Floor & Tables
    this.selectedTableSessionId = null;
    this.rootMount = null;
    this.unsubscribeEvents = [];
    this.posMenuSessionId = null;
    this.posMenuDraftItems = [];
    this.posMenuState = { domain: 'FOOD', activeCategoryId: 'ALL', searchQuery: '' };
    this._sessionCreateOperations = new Map();
  }

  _sessionCreateOperationId(key) {
    if (!this._sessionCreateOperations.has(key)) {
      const token = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);
      this._sessionCreateOperations.set(key, 'SESSION-' + key + '-' + token);
    }
    return this._sessionCreateOperations.get(key);
  }

  _clearSessionCreateOperation(key) {
    this._sessionCreateOperations.delete(key);
  }

  async render(mount, session) {
    if (!mount) return;
    this.rootMount = mount;

    const waiterName = session ? (session.employeeName || session.name || 'Waiter') : 'Staff';
    const waiterId = session ? (session.employeeId || session.id || 'emp-waiter') : 'emp-waiter';
    const tenantId = session ? (session.tenantId || session.tenant_id) : 'tenant_h0qc7wf';

    this.subscribeRealtimeEvents(tenantId);
    // Phase 6: authoritative cloud fetch on mount so a fresh browser/tab sees
    // persisted table_sessions + orders without waiting for the boot hydrate.
    if (this.dataGateway && typeof this.dataGateway.refreshForWorkspace === 'function') {
      await this.dataGateway.refreshForWorkspace('waiter', ['table_sessions', 'orders', 'dining_areas', 'tables_master'], tenantId);
    }
    this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);

    return this.rootMount;
  }

  subscribeRealtimeEvents(tenantId) {
    if (this.unsubscribeEvents.length > 0) return;

    const refreshAll = () => {
      this.updateHeaderBadges(tenantId);
      if (this.activeSubView === 'my_tables' && !this.selectedTableSessionId && this.rootMount) {
        const mount = this.rootMount.querySelector('#waiter-content-mount');
        if (mount) {
          const session = this.authEngine ? this.authEngine.getCurrentSession() : null;
          const waiterName = session ? (session.employeeName || session.name || 'Waiter') : 'Staff';
          const waiterId = session ? (session.employeeId || session.id || 'emp-waiter') : 'emp-waiter';
          this.renderMyTablesView(mount, waiterName, waiterId, tenantId, session);
        }
      }
    };

    const unsubTicket = platformEventBus.subscribe('ticket:status_changed', refreshAll);
    const unsubItem = platformEventBus.subscribe('ticket:item_status_changed', refreshAll);
    const unsubKot = platformEventBus.subscribe('kot:dispatched', refreshAll);
    const unsubBot = platformEventBus.subscribe('bot:dispatched', refreshAll);
    const unsubOrder = platformEventBus.subscribe('order:confirmed', refreshAll);
    const unsubSession = platformEventBus.subscribe('session:created', refreshAll);
    const unsubMilestone = platformEventBus.subscribe('session:milestone:changed', refreshAll);
    const unsubTable = platformEventBus.subscribe('table:state:changed', refreshAll);
    const unsubFinalized = platformEventBus.subscribe('bill:finalized', refreshAll);
    const unsubSettled = platformEventBus.subscribe('bill:settled', refreshAll);
    const unsubReopened = platformEventBus.subscribe('bill:reopened', refreshAll);
    const unsubPaid = platformEventBus.subscribe('payment:recorded', refreshAll);
    const unsubInvoice = platformEventBus.subscribe('invoice:issued', refreshAll);
    const unsubRevision = platformEventBus.subscribe('bill:revision:created', refreshAll);
    const unsubDataChanged = platformEventBus.subscribe('data:changed', refreshAll);

    this.unsubscribeEvents.push(unsubTicket, unsubItem, unsubKot, unsubBot, unsubOrder, unsubSession, unsubMilestone, unsubTable, unsubFinalized, unsubSettled, unsubReopened, unsubPaid, unsubInvoice, unsubRevision, unsubDataChanged);
  }

  getReadyTickets(tenantId) {
    const tickets = orderModel.getAllTickets(tenantId) || [];
    return tickets.filter(t => t.status === 'READY');
  }

  getReadyItems(tenantId) {
    const tickets = orderModel.getAllTickets(tenantId) || [];
    const readyList = [];
    tickets.forEach(t => {
      (t.items || []).forEach(i => {
        const itemStatus = i.itemStatus || t.status;
        if (itemStatus === 'READY') {
          readyList.push({
            ...i,
            tableNumber: t.tableNumber,
            tableCode: t.tableCode,
            ticketId: t.ticketId || t.id,
            sessionId: t.sessionId
          });
        }
      });
    });
    return readyList;
  }

  getReadyTablesCount(tenantId) {
    const readyItems = this.getReadyItems(tenantId);
    const tableSet = new Set(readyItems.map(i => i.tableNumber || i.tableCode));
    return tableSet.size;
  }

  getMyActiveSessions(waiterId, tenantId) {
    // The floor is the source of truth for open table sessions. Do not hide a
    // live session just because its waiter assignment is missing, uses a
    // different identity alias, or was created by another terminal/role.
    // Waiter assignment is descriptive metadata, not an eligibility filter.
    const allSessions = sessionModel.getAllSessions(tenantId) || [];
    return allSessions.filter(s => s && String(s.status || '').toUpperCase() !== 'CLOSED').sort(compareTableSequence);
  }

  updateWorkspaceShell(waiterName, waiterId, tenantId, session) {
    const readyItems = this.getReadyItems(tenantId);
    const readyTablesCount = this.getReadyTablesCount(tenantId);
    const mySessions = this.getMyActiveSessions(waiterId, tenantId);

    this.rootMount.innerHTML = `
      <div class="waiter-workspace animate-fade-in" style="display:flex; flex-direction:column; min-height:calc(100vh - 60px); width:100%;">
        
        <!-- TOP WAITER ACTION & STATUS BAR -->
        <header class="waiter-workspace-header" style="background:var(--bg-surface-1); border-bottom:1px solid var(--border-subtle); padding:12px 20px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div style="display:flex; align-items:center; gap:14px;">
            <div style="font-size:1.4rem;">🍽️</div>
            <div>
              <div style="font-weight:800; font-size:1.1rem; line-height:1.2;">
                Anchor Waiter POS <span style="font-weight:400; color:var(--text-muted); font-size:0.85rem;">• Floor Service Console</span>
              </div>
              <div style="font-size:0.8rem; color:var(--text-secondary); margin-top:2px;">
                Server: <strong>${waiterName}</strong> • Shift: <span class="badge badge-success" style="font-size:0.65rem;">ACTIVE</span>
              </div>
            </div>
          </div>

          <!-- Live Operational KPIs & Alerts -->
          <div id="waiter-header-badges" style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            ${this.renderHeaderBadgesHTML(readyItems, mySessions, readyTablesCount)}
          </div>
        </header>

        <!-- MAIN OPERATIONAL WORKSPACE BODY -->
        <div class="waiter-workspace-body" style="display:flex; flex:1; overflow:hidden;">
          
          <!-- STREAMLINED WAITER SIDEBAR (Zero Admin Clutter) -->
          <aside class="waiter-sidebar" style="width:220px; background:var(--bg-surface-1); border-right:1px solid var(--border-subtle); padding:16px 12px; display:flex; flex-direction:column; justify-content:space-between;">
            <div style="display:flex; flex-direction:column; gap:6px;">
              <div style="font-size:0.7rem; color:var(--text-muted); font-weight:700; text-transform:uppercase; margin-bottom:6px; padding-left:8px;">
                Service Navigation
              </div>
              
              <button class="nav-item waiter-nav-btn ${this.activeSubView === 'floor' ? 'active' : ''}" data-view="floor" style="display:flex; align-items:center; gap:10px; width:100%; text-align:left; padding:10px 14px; border-radius:6px; font-weight:600; font-size:0.9rem; cursor:pointer;">
                <span>🪑</span> Floor & Tables
              </button>

              <button class="nav-item waiter-nav-btn ${this.activeSubView === 'service' ? 'active' : ''}" data-view="service" style="display:flex; align-items:center; justify-content:space-between; width:100%; text-align:left; padding:10px 14px; border-radius:6px; font-weight:600; font-size:0.9rem; cursor:pointer;">
                <span style="display:flex; align-items:center; gap:10px;"><span>🛎️</span> Service & Pickup</span>
                ${readyTablesCount > 0 ? `
                  <span class="badge" style="background:#10b981; color:#fff; font-size:0.7rem; padding:2px 6px; font-weight:800; animation:pulse 1.5s infinite;">${readyTablesCount} TABLES</span>
                ` : `
                  <span class="badge badge-secondary" style="font-size:0.7rem; padding:2px 6px;">0</span>
                `}
              </button>

              <button class="nav-item waiter-nav-btn ${this.activeSubView === 'my_tables' ? 'active' : ''}" data-view="my_tables" style="display:flex; align-items:center; justify-content:space-between; width:100%; text-align:left; padding:10px 14px; border-radius:6px; font-weight:600; font-size:0.9rem; cursor:pointer;">
                <span style="display:flex; align-items:center; gap:10px;"><span>🛎️</span> My Active Tables</span>
                <span class="badge badge-info" style="font-size:0.7rem; padding:2px 6px;">${mySessions.length}</span>
              </button>

              <button class="nav-item waiter-nav-btn ${this.activeSubView === 'menu' ? 'active' : ''}" data-view="menu" style="display:flex; align-items:center; gap:10px; width:100%; text-align:left; padding:10px 14px; border-radius:6px; font-weight:600; font-size:0.9rem; cursor:pointer;">
                <span>🍽️</span> POS Menu & Prices
              </button>

              <button class="nav-item waiter-nav-btn ${this.activeSubView === 'attendance' ? 'active' : ''}" data-view="attendance" style="display:flex; align-items:center; gap:10px; width:100%; text-align:left; padding:10px 14px; border-radius:6px; font-weight:600; font-size:0.9rem; cursor:pointer;">
                <span>🕐</span> My Shift & Timesheet
              </button>
            </div>

            <!-- Lock / Fast Logout -->
            <div style="border-top:1px solid var(--border-subtle); padding-top:12px;">
              <button id="btn-waiter-lock" class="btn-secondary w-full" style="padding:8px 12px; font-size:0.8rem; font-weight:600; display:flex; align-items:center; justify-content:center; gap:6px;">
                🔒 Lock Terminal
              </button>
            </div>
          </aside>

          <!-- ACTIVE CONTENT MOUNT -->
          <main id="waiter-content-mount" class="waiter-content" style="flex:1; padding:20px; overflow-y:auto; background:var(--bg-app);">
            <!-- Sub-view rendered dynamically here -->
          </main>

          <!-- Tablet-only navigation. The desktop sidebar remains unchanged. -->
          <nav class="waiter-tablet-nav" aria-label="Waiter workspace navigation">
            <button type="button" class="waiter-nav-btn ${this.activeSubView === 'floor' ? 'active' : ''}" data-view="floor" aria-label="Floor and tables">
              <span class="waiter-nav-icon">🪑</span><span>Floor</span>
            </button>
            <button type="button" class="waiter-nav-btn ${this.activeSubView === 'service' ? 'active' : ''}" data-view="service" aria-label="Service and pickup">
              <span class="waiter-nav-icon">🛎️</span><span>Pickup</span>
              ${readyTablesCount > 0 ? `<span class="waiter-nav-count">${readyTablesCount}</span>` : ''}
            </button>
            <button type="button" class="waiter-nav-btn ${this.activeSubView === 'my_tables' ? 'active' : ''}" data-view="my_tables" aria-label="My active tables">
              <span class="waiter-nav-icon">🍽️</span><span>My Tables</span>
              <span class="waiter-nav-count">${mySessions.length}</span>
            </button>
            <button type="button" class="waiter-nav-btn ${this.activeSubView === 'menu' ? 'active' : ''}" data-view="menu" aria-label="POS menu">
              <span class="waiter-nav-icon">📋</span><span>Menu</span>
            </button>
            <button type="button" class="waiter-nav-btn ${this.activeSubView === 'attendance' ? 'active' : ''}" data-view="attendance" aria-label="My shift and timesheet">
              <span class="waiter-nav-icon">🕐</span><span>Shift</span>
            </button>
          </nav>
        </div>
      </div>
    `;

    this.bindShellEvents(waiterName, waiterId, tenantId, session);
    this.mountActiveSubView(waiterName, waiterId, tenantId, session);
  }

  renderHeaderBadgesHTML(readyItems, mySessions, readyTablesCount) {
    return `
      ${readyTablesCount > 0 ? `
        <div class="card animate-fade-in" style="background:#10b98122; border:1px solid #10b981; padding:6px 12px; border-radius:6px; display:flex; align-items:center; gap:8px; cursor:pointer;" id="btn-ready-alert">
          <span style="font-size:1.1rem; animation:pulse 1.5s infinite;">🔔</span>
          <span style="color:#10b981; font-weight:700; font-size:0.85rem;">
            ${readyTablesCount} Table${readyTablesCount !== 1 ? 's' : ''} READY for Service Pickup! (${readyItems.length} Dishes)
          </span>
        </div>
      ` : `
        <div style="font-size:0.8rem; color:var(--text-muted); display:flex; align-items:center; gap:6px;">
          <span>🍳</span> Kitchen Queue Normal
        </div>
      `}

      <div style="background:var(--bg-surface-2); padding:6px 12px; border-radius:6px; font-size:0.85rem; font-weight:600;">
        Active Tables: <strong style="color:var(--accent-primary);">${mySessions.length}</strong>
      </div>
    `;
  }

  updateHeaderBadges(tenantId) {
    const badgesEl = this.rootMount.querySelector('#waiter-header-badges');
    if (!badgesEl) return;
    const session = this.authEngine ? this.authEngine.getCurrentSession() : null;
    const waiterId = session ? (session.employeeId || session.id) : null;
    const readyItems = this.getReadyItems(tenantId);
    const readyTablesCount = this.getReadyTablesCount(tenantId);
    const mySessions = this.getMyActiveSessions(waiterId, tenantId);
    badgesEl.innerHTML = this.renderHeaderBadgesHTML(readyItems, mySessions, readyTablesCount);

    const alertBtn = badgesEl.querySelector('#btn-ready-alert');
    if (alertBtn) {
      alertBtn.addEventListener('click', () => {
        this.activeSubView = 'service';
        this.updateWorkspaceShell(session?.employeeName || 'Waiter', waiterId, tenantId, session);
      });
    }
  }

  bindShellEvents(waiterName, waiterId, tenantId, session) {
    this.rootMount.querySelectorAll('.waiter-nav-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeSubView = btn.dataset.view;
        this.selectedTableSessionId = null;
        this.rootMount.querySelectorAll('.waiter-nav-btn').forEach(b => {
          b.classList.toggle('active', b.dataset.view === this.activeSubView);
        });
        this.mountActiveSubView(waiterName, waiterId, tenantId, session);
      });
    });

    const lockBtn = this.rootMount.querySelector('#btn-waiter-lock');
    if (lockBtn) {
      lockBtn.addEventListener('click', () => {
        // Reuse the application shell's lock flow; do not log the waiter out.
        const shellLockButton = document.getElementById('btn-lock-session');
        if (shellLockButton) shellLockButton.click();
      });
    }

    const alertBtn = this.rootMount.querySelector('#btn-ready-alert');
    if (alertBtn) {
      alertBtn.addEventListener('click', () => {
        this.activeSubView = 'service';
        this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);
      });
    }
  }

  mountActiveSubView(waiterName, waiterId, tenantId, session) {
    const mount = this.rootMount.querySelector('#waiter-content-mount');
    if (!mount) return;
    mount.innerHTML = '';

    if (this.selectedTableSessionId) {
      const activeSessionView = new ActiveSessionView({
        sessionId: this.selectedTableSessionId,
        onClose: () => {
          this.selectedTableSessionId = null;
          this.mountActiveSubView(waiterName, waiterId, tenantId, session);
        }
      });
      mount.appendChild(activeSessionView.render());
      return;
    }

    if (this.activeSubView === 'floor') {
      const floorView = new FloorViewerView({ sortOutdoorSeries: true });
      mount.appendChild(floorView.render());
    } else if (this.activeSubView === 'service') {
      this.renderServiceQueueView(mount, waiterName, waiterId, tenantId, session);
    } else if (this.activeSubView === 'my_tables') {
      this.renderMyTablesView(mount, waiterName, waiterId, tenantId, session);
    } else if (this.activeSubView === 'menu') {
      this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
    } else if (this.activeSubView === 'attendance') {
      const attView = new AttendanceView();
      mount.appendChild(attView.render());
    }
  }

  renderServiceQueueView(mount, waiterName, waiterId, tenantId, session) {
    mount.innerHTML = `
      <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h2 style="font-size:1.75rem; margin:0;">🛎️ Service & Table Pickup Queue</h2>
            <p style="color:var(--text-muted); font-size:0.85rem; margin-top:2px;">
              Table-centric service queue detailing ready dishes, in-prep status, and service delay alerts.
            </p>
          </div>
          <button class="btn-primary" id="btn-service-go-floor" style="padding:10px 18px; font-weight:700;">
            🪑 Open Floor Map
          </button>
        </div>

        <div id="service-queue-widget-mount"></div>
      </div>
    `;

    const widgetMount = mount.querySelector('#service-queue-widget-mount');
    if (widgetMount) {
      const widget = new ActiveOrdersWidget({
        title: 'Table Service Queue'
      });
      widgetMount.appendChild(widget.render());
    }

    const goFloorBtn = mount.querySelector('#btn-service-go-floor');
    if (goFloorBtn) {
      goFloorBtn.addEventListener('click', () => {
        this.activeSubView = 'floor';
        this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);
      });
    }
  }

  renderMyTablesView(mount, waiterName, waiterId, tenantId, session) {
    const mySessions = this.getMyActiveSessions(waiterId, tenantId);

    mount.innerHTML = `
      <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h2 style="font-size:1.75rem; margin:0;">🛎️ My Active Dining Tables</h2>
            <p style="color:var(--text-muted); font-size:0.85rem; margin-top:2px;">
              All open table sessions for this restaurant. Click any table card to inspect the order & live kitchen status.
            </p>
          </div>
          <button class="btn-primary" id="btn-mytables-go-floor" style="padding:10px 18px; font-weight:700;">
            🪑 Open Floor Map
          </button>
        </div>

        ${mySessions.length === 0 ? `
          <div class="card" style="padding:60px 20px; text-align:center; background:var(--bg-surface-1); border-radius:8px;">
            <div style="font-size:3rem; margin-bottom:10px;">🍽️</div>
            <h3 style="margin:0 0 6px;">No Active Tables Assigned</h3>
            <p style="color:var(--text-muted); font-size:0.9rem; max-width:460px; margin:0 auto 16px;">
              There are currently no open table sessions. Select an available table from the Floor Map to seat guests.
            </p>
            <button class="btn-primary" id="btn-mytables-open-floor" style="padding:10px 18px; font-weight:700;">
              🪑 Go to Floor Map
            </button>
          </div>
        ` : `
          <div class="grid grid-cols-3 gap-md">
            ${mySessions.map(s => {
              const proj = sessionProjectionService.getSessionProjection(s.id, tenantId);
              const runtime = tableStateMachine.getTableRuntimeState(s.tableNumber, tenantId);
              const physicalState = runtime ? runtime.currentState : s.status;
              const tableDisplayLabel = (proj && proj.tableCode) || s.tableCode || s.table_code || `T-${String(s.tableNumber || s.table_number || 1).padStart(2, '0')}`;

              const readyCount = proj ? proj.readyItems.length : 0;
              const prepCount = proj ? proj.preparingItems.length : 0;

              const isPending = s.status === 'BILL_GENERATED' || s.billStatus === 'GENERATED' || physicalState === 'PAYMENT_PENDING';
              const isPaid = s.status === 'PAYMENT_RECEIVED' || s.billStatus === 'PAID' || physicalState === 'PAID_CLEARING';
              const isRecalled = s.status === 'WAITER_REVISION_REQUIRED' || s.billStatus === 'RECALLED';

              const statusBadgeClass = isPaid ? 'badge-success' : (isPending ? 'badge-warning' : (isRecalled ? 'badge-danger' : (readyCount > 0 ? 'badge-success' : 'badge-info')));
              const badgeLabel = isPaid ? '🟣 PAID / CLEARING'
                : (isPending ? '🟠 PAYMENT PENDING'
                : (isRecalled ? '🔴 BILL RECALLED'
                : (readyCount > 0 ? `🟢 ${readyCount} READY`
                : (prepCount > 0 ? '🔥 IN KITCHEN' : '👤 GUESTS SEATED'))));

              return `
                <div class="card btn-open-waiter-session" data-session-id="${s.id}" style="background:var(--bg-surface-1); border:1px solid var(--border-subtle); padding:16px; border-radius:8px; cursor:pointer; transition:transform 0.15s ease;" title="Click to open Table ${tableDisplayLabel} console">
                  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                    <div style="font-size:1.15rem; font-weight:800; color:var(--text-main);">
                      🍽️ Table ${tableDisplayLabel}
                    </div>
                    <span class="badge ${statusBadgeClass}" style="font-size:0.7rem; font-weight:800;">
                      ${badgeLabel}
                    </span>
                  </div>

                  <div style="font-size:0.85rem; color:var(--text-secondary); margin-bottom:12px;">
                    <div>👥 Guests: <strong>${s.guestCount || 2}</strong></div>
                    <div>📦 Confirmed Items: <strong>${proj ? proj.itemizedList.length : 0}</strong></div>
                    ${readyCount > 0 ? `
                      <div style="color:#10b981; font-weight:700; margin-top:4px;">
                        🔔 ${readyCount} Item(s) READY for service!
                      </div>
                    ` : (prepCount > 0 ? `
                      <div style="color:#f59e0b; font-weight:600; margin-top:4px;">
                        🔥 ${prepCount} Item(s) preparing in kitchen
                      </div>
                    ` : '')}
                  </div>

                  <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid var(--border-subtle); padding-top:10px;">
                    <div style="font-size:0.95rem; font-weight:800; color:var(--accent-primary);">
                      ₹${proj ? (proj.grandTotal || proj.subtotal || 0).toFixed(2) : '0.00'}
                    </div>
                    <button class="btn-secondary" style="padding:4px 10px; font-size:0.75rem; font-weight:700;">
                      Open Session →
                    </button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>
    `;

    const goFloorBtn = mount.querySelector('#btn-mytables-go-floor');
    if (goFloorBtn) {
      goFloorBtn.addEventListener('click', () => {
        this.activeSubView = 'floor';
        this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);
      });
    }

    const openFloorBtn = mount.querySelector('#btn-mytables-open-floor');
    if (openFloorBtn) {
      openFloorBtn.addEventListener('click', () => {
        this.activeSubView = 'floor';
        this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);
      });
    }

    mount.querySelectorAll('.btn-open-waiter-session').forEach(card => {
      card.addEventListener('click', () => {
        this.selectedTableSessionId = card.dataset.sessionId;
        this.mountActiveSubView(waiterName, waiterId, tenantId, session);
      });
    });
  }

  destroy() {
    this.unsubscribeEvents.forEach(unsubscribe => {
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch (_) {}
      }
    });
    this.unsubscribeEvents = [];
    this.rootMount = null;
  }

  renderPosMenuView(mount, waiterName, waiterId, tenantId, session) {
    const activeSessions = sessionModel.getActiveSessions(tenantId)
      .filter(s => !['CLOSED', 'PAYMENT_RECEIVED', 'BILL_GENERATED'].includes(String(s.status || '').toUpperCase()))
      .filter(s => !['PAID', 'GENERATED'].includes(String(s.billStatus || '').toUpperCase()))
      .sort((a, b) => compareTableSequence(a, b));
    const tables = tableMasterModel.getAllMasterTables()
      .filter(t => !t.tenantId || t.tenantId === tenantId)
      .sort(compareTableSequence);
    const activeByTable = new Map();
    activeSessions.forEach(s => {
      const key = String(s.tableId || s.tableCode || s.tableNumber);
      activeByTable.set(key, s);
    });
    if (this.posMenuSessionId && !activeSessions.some(s => (s.id || s.sessionId) === this.posMenuSessionId)) {
      this.posMenuSessionId = null;
      this.posMenuDraftItems = [];
    }
    const selectedSession = activeSessions.find(s => (s.id || s.sessionId) === this.posMenuSessionId) || null;
    const selectedLabel = selectedSession?.tableCode || (selectedSession ? `Table ${selectedSession.tableNumber}` : null);

    mount.innerHTML = `
      <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h2 style="font-size:1.75rem; margin:0;">🍽️ POS Menu & Price Catalog</h2>
            <p style="color:var(--text-muted); font-size:0.85rem; margin-top:2px;">
              Choose a table, add dishes continuously, then review and send the order.
            </p>
          </div>
          <button class="btn-secondary" id="btn-menu-go-floor" style="padding:10px 16px; font-weight:700;">🪑 Open Floor Map</button>
        </div>

        <section class="card" style="padding:14px; display:flex; gap:12px; align-items:end; flex-wrap:wrap; background:var(--bg-surface-1); border:1px solid var(--border-subtle);">
          <div style="flex:1; min-width:220px;">
            <label for="pos-menu-table-select" style="display:block; font-size:.76rem; font-weight:800; color:var(--text-muted); margin-bottom:6px;">ORDER DESTINATION</label>
            <select id="pos-menu-table-select" style="width:100%; min-height:44px; padding:10px 12px; border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-surface-2); color:var(--text-primary);">
              <option value="">Select an active session or available table…</option>
              <optgroup label="Active sessions">
                ${activeSessions.map(s => {
                  const id = s.id || s.sessionId;
                  const label = s.tableCode || `Table ${s.tableNumber}`;
                  return `<option value="session:${id}" ${id === this.posMenuSessionId ? 'selected' : ''}>${label} · ${s.guestCount || 2} guests</option>`;
                }).join('')}
              </optgroup>
              <optgroup label="Available tables">
                ${tables.filter(t => !sessionModel.getActiveSessionForTable(t.id, tenantId)
                  && tableStateMachine.getTableRuntimeState(t.id, tenantId).currentState === 'AVAILABLE')
                  .map(t => `<option value="table:${t.id}">${t.tableCode} · Available</option>`).join('')}
              </optgroup>
            </select>
          </div>
          <button class="btn-primary" id="btn-pos-menu-start-session" style="min-height:44px; padding:10px 16px; font-weight:800;">＋ New Table Session</button>
          ${selectedSession ? `<div style="padding:8px 12px; border-radius:8px; background:var(--bg-surface-2); font-size:.82rem;"><strong>${selectedLabel}</strong><br><span style="color:var(--text-muted);">${selectedSession.guestCount || 2} guests · Session active</span></div>` : ''}
        </section>

        ${selectedSession ? `
          <div style="display:grid; grid-template-columns:minmax(0,1fr) minmax(280px,340px); gap:16px; align-items:start;" class="pos-menu-order-layout">
            <div id="waiter-pos-menu-mount" style="min-width:0;"></div>
            <div id="waiter-pos-menu-drawer-mount" style="min-width:0; position:sticky; top:12px;"></div>
          </div>
          <button type="button" id="btn-pos-menu-floating-cart" class="pos-menu-floating-cart" aria-controls="waiter-pos-menu-drawer-mount" aria-expanded="false">
            <span aria-hidden="true">🛒</span>
            <span>View order</span>
            <span id="pos-menu-floating-cart-count" class="pos-menu-floating-cart-count">0</span>
          </button>
          <style>
            .pos-menu-floating-cart { display:none; }
            @media(max-width:850px) {
              .pos-menu-order-layout { grid-template-columns:minmax(0,1fr) !important; }
              #waiter-pos-menu-drawer-mount {
                display:none; position:fixed !important; inset:0; z-index:10040;
                align-items:flex-end; justify-content:center;
                padding:12px 12px max(12px, env(safe-area-inset-bottom));
                box-sizing:border-box; background:rgba(0,0,0,.48);
              }
              #waiter-pos-menu-drawer-mount.is-open { display:flex; }
              #waiter-pos-menu-drawer-mount > .order-builder-drawer {
                width:min(100%, 560px); max-height:min(78dvh, 720px);
                overflow-y:auto; overscroll-behavior:contain;
                box-shadow:0 -10px 36px rgba(0,0,0,.24);
                border-radius:18px 18px 12px 12px;
              }
              #waiter-pos-menu-drawer-mount .order-builder-drawer.is-collapsed #drawer-items-list,
              #waiter-pos-menu-drawer-mount .order-builder-drawer.is-collapsed .drawer-footer { display:flex; }
              #waiter-pos-menu-drawer-mount .order-builder-drawer.is-collapsed #drawer-items-list { display:flex; }
              .pos-menu-floating-cart {
                display:flex; position:fixed; z-index:10030;
                right:16px; bottom:calc(76px + env(safe-area-inset-bottom));
                align-items:center; gap:9px; min-height:50px;
                padding:0 16px; border:0; border-radius:999px;
                background:var(--accent-primary); color:#111;
                box-shadow:0 8px 24px rgba(0,0,0,.28);
                font-weight:800; font-size:.9rem; cursor:pointer;
              }
              .pos-menu-floating-cart[hidden] { display:none !important; }
              .pos-menu-floating-cart-count {
                display:inline-flex; align-items:center; justify-content:center;
                min-width:24px; height:24px; padding:0 6px;
                border-radius:999px; background:rgba(0,0,0,.16); font-size:.78rem;
              }
              .pos-menu-floating-cart:focus-visible { outline:3px solid var(--text-main); outline-offset:3px; }
            }
          </style>
        ` : `
          <div class="card" style="padding:28px 18px; text-align:center; background:var(--bg-surface-1); border:1px dashed var(--border-subtle);">
            <div style="font-size:2.2rem; margin-bottom:8px;">🪑</div>
            <h3 style="margin:0 0 6px;">Choose where this order belongs</h3>
            <p style="color:var(--text-muted); font-size:.88rem; margin:0;">Select an active table to add more items, or start a new session at an available table.</p>
          </div>
          <div id="waiter-pos-menu-mount"></div>
        `}
      </div>
    `;

    const menuMount = mount.querySelector('#waiter-pos-menu-mount');
    const drawerMount = mount.querySelector('#waiter-pos-menu-drawer-mount');
    const select = mount.querySelector('#pos-menu-table-select');
    if (select) {
      select.addEventListener('change', async () => {
        const value = select.value;
        if (!value) {
          this.posMenuSessionId = null;
          this.posMenuDraftItems = [];
        } else if (value.startsWith('session:')) {
          this.posMenuSessionId = value.slice(8);
          const map = offlineStore.getCollection('order_drafts') || {};
          this.posMenuDraftItems = Array.isArray(map[this.posMenuSessionId]?.items) ? [...map[this.posMenuSessionId].items] : [];
        } else if (value.startsWith('table:')) {
          const tableId = value.slice(6);
          const table = tableMasterModel.getTableMaster(tableId);
          const runtime = table ? tableStateMachine.getTableRuntimeState(table.id, tenantId) : null;
          if (!table || !runtime || runtime.currentState !== 'AVAILABLE' || sessionModel.getActiveSessionForTable(table.id, tenantId)) {
            this.toastManager.showToast({ type: 'info', title: 'Table unavailable', message: 'This table is no longer available. Refresh the menu and choose another table.' });
            this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
            return;
          }
          const guestInput = window.prompt(`Guest count for ${table.tableCode}`, '2');
          if (guestInput === null) {
            this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
            return;
          }
          const guestCount = Math.max(1, Math.min(50, parseInt(guestInput, 10) || 2));
          let created;
          const operationKey = 'POS-SELECT-' + table.id;
          try { created = await sessionModel.createSession({ tableNumber: table.tableNumber, guestCount, assignedWaiterId: waiterId, tenantId, operationId: this._sessionCreateOperationId(operationKey) }); }
          catch (error) { this.toastManager.showToast({ type: 'error', title: 'Session not saved', message: error?.message || String(error) }); return; }
          this._clearSessionCreateOperation(operationKey);
          this.posMenuSessionId = created.id || created.sessionId;
          this.posMenuDraftItems = [];
        }
        this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
      });
    }

    const startBtn = mount.querySelector('#btn-pos-menu-start-session');
    if (startBtn) {
      startBtn.addEventListener('click', () => {
        const available = tables.filter(t => !sessionModel.getActiveSessionForTable(t.id, tenantId)
          && tableStateMachine.getTableRuntimeState(t.id, tenantId).currentState === 'AVAILABLE');
        if (!available.length) {
          this.toastManager.showToast({ type: 'info', title: 'No available tables', message: 'There are no available tables to start a session.' });
          return;
        }
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.58);display:flex;align-items:center;justify-content:center;padding:16px;';
        const dialog = document.createElement('div');
        dialog.style.cssText = 'width:min(420px,100%);padding:20px;border-radius:12px;background:var(--bg-surface-1);color:var(--text-primary);border:1px solid var(--border-subtle);';
        dialog.innerHTML = `
          <h3 style="margin:0 0 12px;">Start a new table session</h3>
          <label style="display:block;font-size:.8rem;font-weight:700;margin-bottom:6px;">Available table</label>
          <select id="pos-new-session-table" style="width:100%;padding:10px;border-radius:7px;background:var(--bg-surface-2);color:inherit;border:1px solid var(--border-subtle);">
            ${available.map(t => `<option value="${t.id}">${t.tableCode}</option>`).join('')}
          </select>
          <label style="display:block;font-size:.8rem;font-weight:700;margin:12px 0 6px;">Guest count</label>
          <input id="pos-new-session-guests" type="number" min="1" max="50" value="2" style="width:100%;box-sizing:border-box;padding:10px;border-radius:7px;background:var(--bg-surface-2);color:inherit;border:1px solid var(--border-subtle);">
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px;">
            <button type="button" id="pos-new-session-cancel" class="btn-secondary">Cancel</button>
            <button type="button" id="pos-new-session-confirm" class="btn-primary">Start session</button>
          </div>
        `;
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
        const close = () => overlay.remove();
        dialog.querySelector('#pos-new-session-cancel').addEventListener('click', close);
        overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
        dialog.querySelector('#pos-new-session-confirm').addEventListener('click', async () => {
          const table = tableMasterModel.getTableMaster(dialog.querySelector('#pos-new-session-table').value);
          const guests = Math.max(1, Math.min(50, parseInt(dialog.querySelector('#pos-new-session-guests').value, 10) || 2));
          if (!table || sessionModel.getActiveSessionForTable(table.id, tenantId)
            || tableStateMachine.getTableRuntimeState(table.id, tenantId).currentState !== 'AVAILABLE') {
            close();
            this.toastManager.showToast({ type: 'info', title: 'Table unavailable', message: 'Choose another available table.' });
            this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
            return;
          }
          let created;
          const operationKey = 'POS-DIALOG-' + table.id;
          try { created = await sessionModel.createSession({ tableNumber: table.tableNumber, guestCount: guests, assignedWaiterId: waiterId, tenantId, operationId: this._sessionCreateOperationId(operationKey) }); }
          catch (error) { this.toastManager.showToast({ type: 'error', title: 'Session not saved', message: error?.message || String(error) }); return; }
          this._clearSessionCreateOperation(operationKey);
          this.posMenuSessionId = created.id || created.sessionId;
          this.posMenuDraftItems = [];
          close();
          this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
        });
      });
    }

    const goFloorBtn = mount.querySelector('#btn-menu-go-floor');
    if (goFloorBtn) goFloorBtn.addEventListener('click', () => {
      this.activeSubView = 'floor';
      this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);
    });

    if (selectedSession && menuMount && drawerMount) {
      const projection = sessionProjectionService.getSessionProjection(selectedSession.id || selectedSession.sessionId, tenantId);
      const table = tableMasterModel.getTableMaster(selectedSession.tableId || selectedSession.tableCode || selectedSession.tableNumber);
      const area = table ? diningAreaModel.getArea(table.areaId) : null;
      const pricingMode = area?.pricingMode || null;
      const browser = new MenuBrowserView({
        pricingMode,
        initialState: this.posMenuState,
        onStateChange: state => { this.posMenuState = state; },
        draftItems: this.posMenuDraftItems,
        onSelectItem: item => {
          const key = item.itemCode || item.itemId || item.id;
          const existing = this.posMenuDraftItems.find(d => (d.itemCode || d.itemId || d.id) === key
            && (d.variantId || d.selectedVariantId || null) === (item.variantId || item.selectedVariantId || null));
          if (existing) existing.quantity = (existing.quantity || 1) + 1;
          else this.posMenuDraftItems.push({ ...item, quantity: 1 });
          this.savePosMenuDraft(this.posMenuSessionId, this.posMenuDraftItems);
          browser.setDraftItems(this.posMenuDraftItems);
          drawer.setDraftItems(this.posMenuDraftItems);
          refreshFloatingCart();
        }
      });
      menuMount.appendChild(browser.render());
      const drawer = new OrderBuilderDrawer({
        draftItems: this.posMenuDraftItems,
        onUpdateItems: items => {
          this.posMenuDraftItems = items;
          this.savePosMenuDraft(this.posMenuSessionId, items);
          browser.setDraftItems(items);
          refreshFloatingCart();
        },
        onReviewOrder: items => {
          const liveProjection = sessionProjectionService.getSessionProjection(this.posMenuSessionId, tenantId);
          if (!liveProjection) {
            this.toastManager.showToast({ type: 'info', title: 'Session unavailable', message: 'Refresh and select the table again.' });
            return;
          }
          const modal = new OrderReviewModal({
            sessionId: this.posMenuSessionId,
            tableNumber: liveProjection.tableNumber,
            tableCode: liveProjection.tableCode,
            draftItems: items,
            onClose: () => {},
            onOrderConfirmed: () => {
              this.posMenuDraftItems = [];
              this.savePosMenuDraft(this.posMenuSessionId, []);
              this.renderPosMenuView(mount, waiterName, waiterId, tenantId, session);
            }
          });
          document.body.appendChild(modal.render());
        }
      });
      drawerMount.appendChild(drawer.render());

      const cartButton = mount.querySelector('#btn-pos-menu-floating-cart');
      const cartCount = mount.querySelector('#pos-menu-floating-cart-count');
      const refreshFloatingCart = () => {
        const count = this.posMenuDraftItems.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0);
        if (cartCount) cartCount.textContent = String(count);
        if (cartButton) {
          cartButton.hidden = count === 0;
          cartButton.setAttribute('aria-label', `View order, ${count} item${count === 1 ? '' : 's'}`);
        }
      };
      const closeCart = () => {
        drawerMount.classList.remove('is-open');
        cartButton?.setAttribute('aria-expanded', 'false');
      };
      if (cartButton) {
        cartButton.addEventListener('click', () => {
          const isOpen = drawerMount.classList.toggle('is-open');
          cartButton.setAttribute('aria-expanded', String(isOpen));
          if (isOpen) {
            drawer.isCollapsed = false;
            drawer.container.classList.remove('is-collapsed');
            drawer.updateContent();
          }
        });
      }
      if (drawerMount) {
        drawerMount.addEventListener('click', event => {
          if (event.target === drawerMount) closeCart();
        });
        const drawerToggle = drawerMount.querySelector('#btn-toggle-cart');
        if (drawerToggle) drawerToggle.addEventListener('click', closeCart);
      }
      refreshFloatingCart();
      this.refreshPosMenuFloatingCart = refreshFloatingCart;
    }
  }

  savePosMenuDraft(sessionId, items) {
    if (!sessionId) return;
    const drafts = offlineStore.getCollection('order_drafts') || {};
    if (items && items.length) drafts[sessionId] = { items, updatedAt: new Date().toISOString() };
    else delete drafts[sessionId];
    offlineStore.setCollection('order_drafts', drafts);
  }
}
