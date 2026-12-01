/**
 * RestaurantOS - Main Application Shell & Workspace Router
 * Orchestrates platform initialization, workspace navigation, session idle locking, and event subscriptions.
 */

import { authEngine } from '../../businessos/platform/authentication/authEngine.js';
import { getDeviceId } from '../../businessos/platform/metadata/entityMetadata.js';
import { platformEventBus, PlatformEventTypes } from '../../businessos/platform/events/platformEvents.js';
import { notificationEngine } from '../../businessos/platform/notifications/notificationEngine.js';
import { rbacEngine } from '../../businessos/platform/authorization/rbacEngine.js';
import { normalizeRoleId, catalogWorkspaceFor, canAccessObservatory } from '../../businessos/platform/authorization/roleCatalog.js';
import { PinPadView } from './capabilities/identity/ui/PinPadView.js';
import { LockScreenView } from './capabilities/identity/ui/LockScreenView.js';
import { UserManagementView } from './capabilities/user_employee/ui/UserManagementView.js';
import { DeviceConfigView } from './capabilities/device_management/ui/DeviceConfigView.js';
import { PrinterSettingsView } from './capabilities/device_management/ui/PrinterSettingsView.js';
import { ModularConfigView } from './capabilities/configuration/ui/ModularConfigView.js';
import { AttendanceView } from './capabilities/attendance/ui/AttendanceView.js';
import { FloorViewerView } from './capabilities/restaurant_layout/ui/FloorViewerView.js';

import { KitchenDashboardView } from './capabilities/kitchen/ui/KitchenDashboardView.js';
import { KitchenProductionView } from './capabilities/kitchen/ui/KitchenProductionView.js';
import { KitchenInventoryView } from './capabilities/kitchen/ui/KitchenInventoryView.js';
import { KitchenMenuView } from './capabilities/kitchen/ui/KitchenMenuView.js';
import { KitchenRecipeView } from './capabilities/kitchen/ui/KitchenRecipeView.js';
import { KitchenReportsView } from './capabilities/kitchen/ui/KitchenReportsView.js';

import { MenuBrowserView } from './capabilities/order_management/ui/MenuBrowserView.js';
import { ActiveSessionView } from './capabilities/guest_service/ui/ActiveSessionView.js';
import { AdminWorkspaceView } from './capabilities/setup_wizard/ui/AdminWorkspaceView.js';
import { SuperAdminWorkspaceView } from './capabilities/setup_wizard/ui/SuperAdminWorkspaceView.js';
import { ManagerWorkspaceView } from './capabilities/manager/ui/ManagerWorkspaceView.js';
import { InventoryWorkspaceView } from './capabilities/inventory/ui/InventoryWorkspaceView.js';
import { KitchenDisplaySystemView } from './capabilities/kitchen/ui/KitchenDisplaySystemView.js';
import { WaiterWorkspaceView } from './capabilities/guest_service/ui/WaiterWorkspaceView.js';
import { MobileWaiterWorkspaceView } from './capabilities/guest_service/mobile/MobileWaiterWorkspaceView.js';
import { AccountsCaWorkspaceView } from './capabilities/accounting/ui/AccountsCaWorkspaceView.js';
import { OwnerWorkspaceView } from './capabilities/owner/ui/OwnerWorkspaceView.js';
import { ObservabilityControlCenterView } from './capabilities/observability/ui/ObservabilityControlCenterView.js';
import { BarWorkspaceView } from './capabilities/bar/ui/BarWorkspaceView.js';
import { RetailWorkspaceView } from './capabilities/retail/ui/RetailWorkspaceView.js';
import { CashierWorkspaceView } from './capabilities/billing/ui/CashierWorkspaceView.js';
import { orderModel } from '../../businessos/platform/ordering/orderModel.js';
import { productionRoutingEngine } from '../../businessos/platform/ordering/productionRoutingEngine.js';
import { ConnectivityComponent } from '../../businessos/platform/connectivity/connectivityComponent.js';
import { connectivityManager } from '../../businessos/platform/connectivity/connectivityManager.js';

export class ApplicationShell {
  constructor(deps = {}) {
    this.appEl = null;
    this.activeWorkspace = 'waiter';
    this.activeSubView = 'auto';
    this.kitchenActiveTab = 'catalog';
    this.lockScreenComponent = null;

    // Dependency Injection
    this.container = deps.container || deps.applicationContainer || null;
    this.authEngine = deps.authEngine || (deps.appDependencies ? deps.appDependencies.authEngine : authEngine);
    this.platformEventBus = deps.platformEventBus || (deps.appDependencies ? deps.appDependencies.platformEventBus : platformEventBus);
    this.notificationEngine = deps.notificationEngine || (deps.appDependencies ? deps.appDependencies.notificationEngine : notificationEngine);
    this.rbacEngine = deps.rbacEngine || (deps.appDependencies ? deps.appDependencies.rbacEngine : rbacEngine);
    this.repositories = deps.repositories || (deps.appDependencies ? deps.appDependencies.repositories : null);
    this.connectivityComponent = new ConnectivityComponent({ connectivityManager });
  }

  _getDataGateway() {
    if (this.container && this.container.dataGateway) return this.container.dataGateway;
    if (this.container && this.container.platformContainer) return this.container.platformContainer.dataGateway;
    if (this.authEngine && this.authEngine.dataGateway) return this.authEngine.dataGateway;
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) return window.__APP__.platform.dataGateway;
    return null;
  }

  init() {
    if (typeof document !== 'undefined') {
      this.appEl = document.getElementById('app');
      this.subscribePlatformEvents();
      this.render();
    }
  }

  subscribePlatformEvents() {
    this.platformEventBus.subscribe(PlatformEventTypes.SESSION_LOCKED, (envelope) => {
      this.handleSessionLocked(envelope.payload);
    });

    this.platformEventBus.subscribe(PlatformEventTypes.NOTIFICATION_EMITTED, (envelope) => {
      this.showToast(envelope.payload);
    });
  }

  render() {
    const session = this.authEngine.getCurrentSession();

    if (!session) {
      this.renderPinPad();
      return;
    }

    this.activeWorkspace = session.workspace;
    if (this.activeSubView === 'auto') {
      if (session.workspace === 'kitchen') this.activeSubView = 'kitchen';
      else if (session.workspace === 'inventory') this.activeSubView = 'kitchen_inventory';
      else if (session.workspace === 'cashier') this.activeSubView = 'cashier';
      else if (session.workspace === 'bar') this.activeSubView = 'menu_browser';
      else if (session.workspace === 'admin' || session.workspace === 'manager' || session.workspace === 'superadmin') this.activeSubView = 'dashboard';
      else this.activeSubView = 'floor';
    }

    this.renderWorkspace(session);
  }

  renderPinPad() {
    if (!this.appEl) return;
    this.appEl.innerHTML = `
      <div style="min-height:100vh; display:flex; align-items:center; justify-content:center; padding:var(--space-md); overflow-y:auto; -webkit-overflow-scrolling:touch;">
        <div id="pin-pad-mount" style="width:100%; max-width:420px;"></div>
      </div>
    `;

    const pinPad = new PinPadView({
      authEngine: this.authEngine,
      dataGateway: this._getDataGateway(),
      appDependencies: this.container ? this.container.appDependencies : null,
      onSuccess: () => {
        this.activeSubView = 'auto';
        this.render();
      },
      deviceId: getDeviceId()
    });

    const mount = this.appEl.querySelector('#pin-pad-mount');
    if (mount) mount.appendChild(pinPad.render());
  }

  async renderWorkspace(session) {
    if (!this.appEl) return;

    // Route through the canonical role catalog so legacy role-id strings
    // (role-bar, role-inventory-manager, ...) collapse to their canonical form
    // and the workspace derived from the role always matches the catalog.
    const canonicalRoleId = normalizeRoleId(session.roleId);
    // session.workspace wins for explicit non-role routes (kds, accounts alias);
    // otherwise the workspace is derived from the catalog role.
    const routingWorkspace = session.workspace || catalogWorkspaceFor(canonicalRoleId);

    const displayRoleName = session.roleName || session.role_name || session.role || (canonicalRoleId ? canonicalRoleId.replace('role-', '').replace(/-/g, ' ').toUpperCase() : routingWorkspace || 'Staff');
    const isWaiterWorkspace = routingWorkspace === 'waiter' || canonicalRoleId === 'role-waiter';
    const mobileByDevice = typeof window !== 'undefined' && (
      window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 1024
    );
    let waiterViewMode = mobileByDevice ? 'mobile' : 'desktop';
    if (isWaiterWorkspace && !mobileByDevice && typeof localStorage !== 'undefined') {
      try {
        const savedMode = localStorage.getItem('anchor.waiter.viewMode');
        if (savedMode === 'mobile' || savedMode === 'desktop') waiterViewMode = savedMode;
      } catch (_) {}
    }
    this.waiterViewMode = waiterViewMode;

    this.appEl.innerHTML = `
      <div class="flex-col h-full ${isWaiterWorkspace ? 'app-shell-waiter' : ''} ${isWaiterWorkspace && waiterViewMode === 'mobile' ? 'waiter-force-mobile' : ''}" style="min-height:100vh;">
        <!-- Persistent Platform Connectivity Banner -->
        <div id="connectivity-banner-mount" style="width:100%; display:none;"></div>

        <!-- Top Header Controls -->
        <header class="app-header">
          <div class="flex items-center gap-md" style="flex-wrap:wrap;">
            <div style="font-weight:700; font-size:1.25rem; color:var(--accent-primary);">Anchor BusinessOS</div>
            <span class="badge ${session.workspace === 'superadmin' ? 'badge-warning' : 'badge-info'}" style="text-transform:uppercase;">${session.workspace} WORKSPACE</span>
          </div>

          <div class="flex items-center gap-md" style="flex-wrap:wrap;">
            <!-- Header Connectivity Status Badge Mount -->
            <div id="connectivity-status-mount"></div>
            ${isWaiterWorkspace && !mobileByDevice ? `<button class="btn-secondary waiter-view-toggle" id="btn-waiter-view-toggle" type="button" aria-label="Switch waiter layout" style="padding:8px 12px;">${waiterViewMode === 'mobile' ? '▦ Mobile View · Switch to Desktop' : '▣ Desktop View · Switch to Mobile'}</button>` : ''}

            <div class="employee-confirm-avatar" style="padding:4px 12px;">
              <img src="${session.avatarUrl || 'https://api.dicebear.com/7.x/avataaars/svg?seed=' + encodeURIComponent(session.employeeName || 'Staff')}" class="employee-avatar-img" alt="${session.employeeName}" style="width:32px; height:32px; border-radius:50%;">
              <div style="font-size:0.875rem;">
                <span style="font-weight:600;">${session.employeeName || session.name || 'Staff'}</span>
                <span style="color:var(--text-muted); margin-left:4px;">(${displayRoleName})</span>
              </div>
            </div>

            <button class="btn-secondary" id="btn-lock-session" title="Lock Session" style="padding:8px 12px;">🔒 Lock</button>
            ${this._canViewSubView(session, 'ca') && this.activeSubView !== 'ca' && this.activeSubView !== 'accounts' ? `<button class="btn-secondary" id="btn-accounts-compliance" title="Accounts & Compliance" style="padding:8px 12px;">📚 Accounts & Compliance</button>` : ''}
            ${this.activeSubView === 'ca' || this.activeSubView === 'accounts' ? `<button class="btn-secondary" id="btn-back-workspace" title="Return to your workspace" style="padding:8px 12px;">← Back to Workspace</button>` : ''}
            ${this._isObservatoryAllowed(canonicalRoleId) ? `<button class="btn-secondary" id="btn-observatory" title="Observability Control Center" style="padding:8px 12px;">🛰️ Observatory</button>` : ''}
            ${typeof window !== 'undefined' && window.anchorDesktop && this._canViewSubView(session, 'printer_settings') ? `<button class="btn-secondary" id="btn-printer-settings" title="Printer Settings" style="padding:8px 12px;">🖨️ Printers</button>` : ''}
            ${this.activeSubView === 'printer_settings' ? `<button class="btn-secondary" id="btn-back-printer-settings" style="padding:8px 12px;">← Back</button>` : ''}
            <button class="btn-secondary" id="btn-logout" title="Clock Out & Logout" style="padding:8px 12px; color:var(--status-danger);">🚪 Logout</button>
          </div>
        </header>
        <!-- Main Body Workspace Mount -->
        <main id="workspace-root-mount" style="flex:1; width:100%; display:flex; flex-direction:column;"></main>
        <div id="admin-modal-mount"></div>
      </div>
    `;

    this.bindHeaderEvents();
    if (this.connectivityComponent) {
      this.connectivityComponent.mount(
        this.appEl.querySelector('#connectivity-status-mount'),
        this.appEl.querySelector('#connectivity-banner-mount')
      );
    }
    const rootMount = this.appEl.querySelector('#workspace-root-mount');

    const opts = {
      repositories: this.repositories,
      dataGateway: this._getDataGateway(),
      authEngine: this.authEngine,
      platformEventBus: this.platformEventBus
    };

    // Tear down the previous workspace instance before building a new one so its
    // platform event-bus subscriptions do not leak across full app re-renders
    // (the shell resets this.appEl.innerHTML, which drops DOM listeners but not
    // JS bus subscriptions). Only tracked when the workspace exposes destroy().
    if (this._activeWorkspaceInstance && typeof this._activeWorkspaceInstance.destroy === 'function') {
      try { this._activeWorkspaceInstance.destroy(); } catch (_) {}
    }
    this._activeWorkspaceInstance = null;

    if (this.activeSubView === 'printer_settings') {
      if (!window.anchorDesktop || !this._canViewSubView(session, 'printer_settings')) {
        rootMount.innerHTML = '<div class="card" style="padding:24px;">Printer settings are available to Admin, Owner and Manager in the desktop app only.</div>';
        return;
      }
      const printerView = new PrinterSettingsView({ session });
      this._activeWorkspaceInstance = printerView;
      await printerView.render(rootMount);
      return;
    }

    // Observatory Control Center takes precedence over normal workspace routing
    // when on its hash route AND the role is allowlisted (superadmin/owner). All
    // other roles fall through to their workspace (fail-closed).
    // Accounts & Compliance is an explicitly permission-gated cross-workspace
    // destination. Admin, Owner and Super Admin can open it from their own
    // workspace without changing their assigned role/workspace. CA remains
    // read-only inside AccountsCaWorkspaceView.
    if ((this.activeSubView === 'ca' || this.activeSubView === 'accounts') && this._canViewSubView(session, 'ca')) {
      const accountsWs = new AccountsCaWorkspaceView(opts);
      this._activeWorkspaceInstance = accountsWs;
      await accountsWs.render(rootMount, session);
      return;
    }

    if (this._isObservatoryRoute(canonicalRoleId)) {
      const obsView = new ObservabilityControlCenterView({
        ...opts,
        onBack: () => {
          if (typeof location !== 'undefined') location.hash = '';
          this.activeSubView = 'auto';
          this.render();
        }
      });
      this._activeWorkspaceInstance = obsView;
      obsView.render(rootMount, session);
      return;
    }

    if (routingWorkspace === 'superadmin' || canonicalRoleId === 'role-superadmin') {
      const superAdminWs = new SuperAdminWorkspaceView(opts);
      this._activeWorkspaceInstance = superAdminWs;
      await superAdminWs.render(rootMount, session);
    } else if (routingWorkspace === 'admin' || canonicalRoleId === 'role-admin') {
      const adminWs = new AdminWorkspaceView(opts);
      this._activeWorkspaceInstance = adminWs;
      await adminWs.render(rootMount, session);
    } else if (routingWorkspace === 'manager' || canonicalRoleId === 'role-manager') {
      const managerWs = new ManagerWorkspaceView(opts);
      this._activeWorkspaceInstance = managerWs;
      await managerWs.render(rootMount, session);
    } else if (routingWorkspace === 'inventory' || canonicalRoleId === 'role-inventory') {
      const inventoryWs = new InventoryWorkspaceView(opts);
      this._activeWorkspaceInstance = inventoryWs;
      await inventoryWs.render(rootMount, session);
    } else if (routingWorkspace === 'owner' || canonicalRoleId === 'role-owner') {
      const ownerWs = new OwnerWorkspaceView(opts);
      this._activeWorkspaceInstance = ownerWs;
      await ownerWs.render(rootMount, session);
    } else if (routingWorkspace === 'bar' || canonicalRoleId === 'role-bartender') {
      const barWs = new BarWorkspaceView(opts);
      this._activeWorkspaceInstance = barWs;
      await barWs.render(rootMount, session);
    } else if (routingWorkspace === 'retail' || canonicalRoleId === 'role-retail-manager') {
      const retailWs = new RetailWorkspaceView(opts);
      this._activeWorkspaceInstance = retailWs;
      await retailWs.render(rootMount, session);
    } else if (routingWorkspace === 'ca' || routingWorkspace === 'accounts' || canonicalRoleId === 'role-ca') {
      const caWs = new AccountsCaWorkspaceView(opts);
      this._activeWorkspaceInstance = caWs;
      await caWs.render(rootMount, session);
    } else if (this.activeSubView === 'kds' || routingWorkspace === 'kds') {
      this.renderKDSWorkspace(rootMount, session);
    } else if (routingWorkspace === 'waiter' || canonicalRoleId === 'role-waiter') {
      const WaiterView = waiterViewMode === 'mobile' ? MobileWaiterWorkspaceView : WaiterWorkspaceView;
      const waiterWs = new WaiterView(opts);
      if (this._waiterViewSnapshot) {
        waiterWs.activeSubView = this._waiterViewSnapshot.activeSubView || 'floor';
        waiterWs.selectedTableSessionId = this._waiterViewSnapshot.selectedTableSessionId || null;
        this._waiterViewSnapshot = null;
      }
      this._activeWorkspaceInstance = waiterWs;
      await waiterWs.render(rootMount, session);
    } else {
      // Default / Navigation Layout for other workspaces
      rootMount.innerHTML = `
        <div class="app-layout-body">
          <aside class="app-sidebar flex-col gap-sm">
            ${this.renderSidebarNav(session)}
          </aside>
          <main class="app-main" id="workspace-mount"></main>
        </div>
      `;
      this.bindSidebarEvents(session);
      this.mountSubView(session);
    }
  }

  // Map each sidebar sub-view to the permission required to open it. Views not
  // listed require no specific permission (open to any authenticated role).
  _subViewPermission(view) {
    return {
      'ca': 'accounting.view',
      'accounts': 'accounting.view',
      'cashier': 'cashier.view',
      'inbox': 'cashier.view',
      'invoices': 'cashier.view',
      'payments': 'cashier.view',
      'reports': 'reports.view',
      'kitchen': 'kitchen.view',
      'kds': 'kitchen.view',
      'floor': 'floor.view',
      'menu_browser': 'order.create',
      'active_sessions': 'session.view',
      'kitchen_inventory': 'inventory.view',
      'kitchen_menu': 'inventory.view',
      'kitchen_recipe': 'recipe.view',
      'attendance': 'attendance.view',
      'users': 'user.create',
      'devices': 'user.create',
      'config': 'config.manage',
      'printer_settings': 'printer.manage'
    }[view] || null;
  }

  // True when the session's role may open a sub-view. Unknown roles fail closed
  // (catalogHasPermission returns false for unrecognised role ids).
  _canViewSubView(session, view) {
    // The observatory is a dedicated diagnostics surface restricted to an
    // explicit allowlist. Checked BEFORE the permission map so it never depends
    // on the '*' wildcard (which role-admin also holds and must be excluded).
    if (view === 'observatory') {
      const roleId = (session && (session.roleId || session.role_id)) || '';
      return this._isObservatoryAllowed(normalizeRoleId(roleId));
    }
    const perm = this._subViewPermission(view);
    if (!perm) return true;
    const roleId = (session && (session.roleId || session.role_id)) || 'role-waiter';
    return this.rbacEngine.hasPermission(roleId, perm);
  }

  // Observatory access allowlist (superadmin + owner only). Delegates to the
  // canonical role catalog so the rule lives in one place and fails closed.
  _isObservatoryAllowed(canonicalRoleId) {
    return canAccessObservatory(canonicalRoleId);
  }

  // True when the browser is on the #/observatory route AND the role is allowed.
  _isObservatoryRoute(canonicalRoleId) {
    try {
      const h = (typeof location !== 'undefined' && location.hash) || '';
      const onRoute = h === '#/observatory' || h === '#observatory';
      return onRoute && this._isObservatoryAllowed(canonicalRoleId);
    } catch {
      return false;
    }
  }

  // Sidebar entry helper: emits the nav button only when the role may open it.
  _navItem(session, view, active, label) {
    if (!this._canViewSubView(session, view)) return '';
    return `<button class="nav-item ${active ? 'active' : ''}" data-view="${view}">${label}</button>`;
  }

  renderSidebarNav(session) {
    const isCashier = session.workspace === 'cashier' || session.roleId === 'role-cashier';
    const isManagerOrAdmin = this.rbacEngine.hasPermission(session.roleId, 'user.create') || this.rbacEngine.hasPermission(session.roleId, '*');

    if (isCashier) {
      return `
        <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase; margin-bottom:6px; padding-left:8px;">💰 CASHIER & BILLING</div>
        <button class="nav-item ${this.activeSubView === 'cashier' || this.activeSubView === 'inbox' ? 'active' : ''}" data-view="cashier">📥 Bill Inbox</button>
        <button class="nav-item ${this.activeSubView === 'invoices' ? 'active' : ''}" data-view="invoices">🧾 Invoice Register</button>
        <button class="nav-item ${this.activeSubView === 'payments' ? 'active' : ''}" data-view="payments">💳 Payments Ledger</button>
        <button class="nav-item ${this.activeSubView === 'reports' ? 'active' : ''}" data-view="reports">📊 Cashier Reports</button>
        <button class="nav-item ${this.activeSubView === 'shift' ? 'active' : ''}" data-view="shift">🕐 My Shift</button>

        <style>
          .nav-item {
            width: 100%;
            text-align: left;
            padding: var(--space-sm) var(--space-md);
            border-radius: var(--radius-sm);
            font-size: var(--font-size-sm);
            color: var(--text-secondary);
            transition: all var(--transition-fast);
          }
          .nav-item:hover, .nav-item.active {
            background-color: var(--bg-surface-2);
            color: var(--accent-primary);
            font-weight: 600;
          }
        </style>
      `;
    }

    const isKitchen = session.workspace === 'kitchen' || session.roleId === 'role-chef';
    if (isKitchen) {
      // Inventory & Stock is a chef-only concern; line cooks / other kitchen staff
      // (any kitchen role without recipe-view authority) must not see it.
      const isChef = session.roleId === 'role-chef' || this.rbacEngine.hasPermission(session.roleId, 'recipe.view');
      return `
        <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-bottom:4px; padding-left:8px;">Kitchen</div>

        <button class="nav-item ${this.activeSubView === 'dashboard' ? 'active' : ''}" data-view="dashboard">📌 Main Overview</button>
        <button class="nav-item ${this.activeSubView === 'kitchen' ? 'active' : ''}" data-view="kitchen">👨‍ Kitchen Tower</button>
        <button class="nav-item ${this.activeSubView === 'kds' ? 'active' : ''}" data-view="kds">🔥 Live KDS Display</button>

        ${isChef ? `
          <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-top:12px; margin-bottom:4px; padding-left:8px;">Inventory & Stock</div>
          <button class="nav-item ${this.activeSubView === 'kitchen_inventory' ? 'active' : ''}" data-view="kitchen_inventory">📦 Kitchen Stock</button>
          <button class="nav-item ${this.activeSubView === 'kitchen_menu' ? 'active' : ''}" data-view="kitchen_menu">📋 Menu Master</button>
          <button class="nav-item ${this.activeSubView === 'kitchen_recipe' ? 'active' : ''}" data-view="kitchen_recipe">📖 Recipe Book</button>
        ` : ''}

        <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-top:12px; margin-bottom:4px; padding-left:8px;">Staff & Operations</div>
        <button class="nav-item ${this.activeSubView === 'attendance' ? 'active' : ''}" data-view="attendance">⏱️ Timesheet</button>

        <style>
          .nav-item {
            width: 100%;
            text-align: left;
            padding: var(--space-sm) var(--space-md);
            border-radius: var(--radius-sm);
            font-size: var(--font-size-sm);
            color: var(--text-secondary);
            transition: all var(--transition-fast);
          }
          .nav-item:hover, .nav-item.active {
            background-color: var(--bg-surface-2);
            color: var(--accent-primary);
            font-weight: 600;
          }
        </style>
      `;
    }

    return `
      <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-bottom:4px; padding-left:8px;">Workspace Modules</div>
      
      <button class="nav-item ${this.activeSubView === 'dashboard' ? 'active' : ''}" data-view="dashboard">📌 Main Overview</button>
      ${this._navItem(session, 'ca', this.activeSubView === 'ca' || this.activeSubView === 'accounts', '📚 Accounts & Compliance')}
      ${this._navItem(session, 'cashier', this.activeSubView === 'cashier', '💰 Bill Inbox & Cashier')}
      ${this._navItem(session, 'kitchen', this.activeSubView === 'kitchen', '👨‍🍳 Kitchen Tower')}
      ${this._navItem(session, 'kds', this.activeSubView === 'kds', '🔥 Live KDS Display')}
      ${this._navItem(session, 'floor', this.activeSubView === 'floor', '🗺️ Floor & Layout')}
      ${this._navItem(session, 'menu_browser', this.activeSubView === 'menu_browser', '🍽️ POS Menu Browser')}
      ${this._navItem(session, 'active_sessions', this.activeSubView === 'active_sessions', '🛎️ Active Guest Sessions')}

      ${this._canViewSubView(session, 'kitchen_inventory') ? `
        <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-top:12px; margin-bottom:4px; padding-left:8px;">Inventory & Stock</div>
        ${this._navItem(session, 'kitchen_inventory', this.activeSubView === 'kitchen_inventory', '📦 Kitchen Stock')}
        ${this._navItem(session, 'kitchen_menu', this.activeSubView === 'kitchen_menu', '📋 Menu Master')}
        ${this._navItem(session, 'kitchen_recipe', this.activeSubView === 'kitchen_recipe', '📖 Recipe Book')}
      ` : ''}

      ${this._canViewSubView(session, 'attendance') ? `
        <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-top:12px; margin-bottom:4px; padding-left:8px;">Staff & Operations</div>
        ${this._navItem(session, 'attendance', this.activeSubView === 'attendance', '⏱️ Timesheet')}
      ` : ''}

      ${isManagerOrAdmin ? `
        <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase; margin-top:12px; margin-bottom:4px; padding-left:8px;">Administration</div>
        <button class="nav-item ${this.activeSubView === 'users' ? 'active' : ''}" data-view="users">👥 Staff & Roles</button>
        <button class="nav-item ${this.activeSubView === 'devices' ? 'active' : ''}" data-view="devices">📱 Devices</button>
        <button class="nav-item ${this.activeSubView === 'config' ? 'active' : ''}" data-view="config">⚙️ System Config</button>
      ` : ''}

      <style>
        .nav-item {
          width: 100%;
          text-align: left;
          padding: var(--space-sm) var(--space-md);
          border-radius: var(--radius-sm);
          font-size: var(--font-size-sm);
          color: var(--text-secondary);
          transition: all var(--transition-fast);
        }
        .nav-item:hover, .nav-item.active {
          background-color: var(--bg-surface-2);
          color: var(--accent-primary);
          font-weight: 600;
        }
      </style>
    `;
  }

  bindHeaderEvents() {
    if (!this.appEl) return;

    const lockBtn = this.appEl.querySelector('#btn-lock-session');
    if (lockBtn) {
      lockBtn.addEventListener('click', () => {
        this.authEngine.lockSession();
      });
    }

    const viewToggle = this.appEl.querySelector('#btn-waiter-view-toggle');
    if (viewToggle) {
      viewToggle.addEventListener('click', () => {
        const nextMode = this.waiterViewMode === 'mobile' ? 'desktop' : 'mobile';
        try { localStorage.setItem('anchor.waiter.viewMode', nextMode); } catch (_) {}
        this.waiterViewMode = nextMode;
        const currentView = this._activeWorkspaceInstance;
        if (currentView && (currentView instanceof WaiterWorkspaceView)) {
          this._waiterViewSnapshot = {
            activeSubView: currentView.activeSubView,
            selectedTableSessionId: currentView.selectedTableSessionId
          };
        }
        const session = this.authEngine.getCurrentSession();
        if (session) this.renderWorkspace(session);
      });
    }

    const logoutBtn = this.appEl.querySelector('#btn-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', () => {
        this.authEngine.logout();
        this.activeSubView = 'auto';
        this.render();
      });
    }

    const printerBtn = this.appEl.querySelector('#btn-printer-settings');
    if (printerBtn) printerBtn.addEventListener('click', () => {
      this.activeSubView = 'printer_settings';
      this.render();
    });
    const backPrinterBtn = this.appEl.querySelector('#btn-back-printer-settings');
    if (backPrinterBtn) backPrinterBtn.addEventListener('click', () => {
      this.activeSubView = 'auto';
      this.render();
    });

    const accountsBtn = this.appEl.querySelector('#btn-accounts-compliance');
    if (accountsBtn) {
      accountsBtn.addEventListener('click', () => {
        this.activeSubView = 'ca';
        this.render();
      });
    }

    const backWorkspaceBtn = this.appEl.querySelector('#btn-back-workspace');
    if (backWorkspaceBtn) {
      backWorkspaceBtn.addEventListener('click', () => {
        this.activeSubView = 'auto';
        this.render();
      });
    }

    // Observatory entry (rendered only for the allowlist). Navigates via the
    // hash route so renderWorkspace re-resolves access on every render.
    const obsBtn = this.appEl.querySelector('#btn-observatory');
    if (obsBtn) {
      obsBtn.addEventListener('click', () => {
        if (typeof location !== 'undefined') location.hash = '#/observatory';
        this.render();
      });
    }
  }

  bindSidebarEvents(session) {
    if (!this.appEl) return;
    const navBtns = this.appEl.querySelectorAll('.nav-item');
    navBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeSubView = btn.dataset.view;
        this.renderWorkspace(session);
      });
    });
  }

  mountSubView(session) {
    if (!this.appEl) return;
    const mount = this.appEl.querySelector('#workspace-mount');
    if (!mount) return;
    // Tear down the previous restaurant sub-view (e.g. the Cashier workspace and
    // its Cash Box panel) before re-mounting so their event subscriptions do not
    // leak across nav. Only acts when the tracked instance exposes destroy().
    if (this._activeSubViewInstance && typeof this._activeSubViewInstance.destroy === 'function') {
      try { this._activeSubViewInstance.destroy(); } catch (_) {}
    }
    this._activeSubViewInstance = null;
    mount.innerHTML = '';

    // RBAC enforcement (fail-closed): a role cannot mount a sub-view it lacks the
    // permission for, even if it reached the view through state/URL rather than nav.
    if (!this._canViewSubView(session, this.activeSubView)) {
      mount.innerHTML = `<div class="card" style="padding:40px; text-align:center; color:var(--text-muted);">\ud83d\udd12 You do not have permission to open this section.</div>`;
      return;
    }

    const opts = {
      repositories: this.repositories,
      dataGateway: this._getDataGateway(),
      authEngine: this.authEngine,
      platformEventBus: this.platformEventBus
    };

    if (this.activeSubView === 'owner') {
      const view = new OwnerWorkspaceView(opts);
      mount.appendChild(view.render(mount, session, this.activeSubView));
    } else if (this.activeSubView === 'observatory') {
      const view = new ObservabilityControlCenterView({
        ...opts,
        onBack: () => { this.activeSubView = 'auto'; this.render(); }
      });
      this._activeSubViewInstance = view;
      view.render(mount, session);
    } else if (this.activeSubView === 'cashier' || this.activeSubView === 'inbox' || this.activeSubView === 'invoices' || this.activeSubView === 'payments' || this.activeSubView === 'reports' || this.activeSubView === 'shift') {
      const view = new CashierWorkspaceView(opts);
      this._activeSubViewInstance = view;
      mount.appendChild(view.render(mount, session, this.activeSubView));
    } else if (this.activeSubView === 'ca' || this.activeSubView === 'accounts') {
      const view = new AccountsCaWorkspaceView(opts);
      mount.appendChild(view.render(mount, session, this.activeSubView));
    } else if (this.activeSubView === 'kitchen') {
      this.renderKitchenTower(mount, session, opts);
    } else if (this.activeSubView === 'kds') {
      this.renderKDSWorkspace(mount, session);
    } else if (this.activeSubView === 'floor') {
      const view = new FloorViewerView(opts);
      mount.appendChild(view.render());
    } else if (this.activeSubView === 'dashboard') {
      mount.appendChild(this.renderMainOverview(session));
    } else if (this.activeSubView === 'attendance') {
      const view = new AttendanceView(opts);
      mount.appendChild(view.render());
    } else if (this.activeSubView === 'users') {
      const view = new UserManagementView(opts);
      mount.appendChild(view.render());
    } else if (this.activeSubView === 'devices') {
      const view = new DeviceConfigView(opts);
      mount.appendChild(view.render());
    } else if (this.activeSubView === 'config') {
      const view = new ModularConfigView(opts);
      mount.appendChild(view.render());
    } else if (this.activeSubView === 'kitchen_inventory') {
      const view = new KitchenInventoryView(opts);
      if (typeof view.render === 'function') {
        view.render(mount, session);
      }
    } else if (this.activeSubView === 'kitchen_menu') {
      const view = new KitchenMenuView(opts);
      if (typeof view.render === 'function') {
        view.render(mount, session);
      }
    } else if (this.activeSubView === 'kitchen_recipe') {
      const view = new KitchenRecipeView(opts);
      if (typeof view.render === 'function') {
        view.render(mount, session);
      }
    } else if (this.activeSubView === 'menu_browser') {
      const view = new MenuBrowserView(opts);
      mount.appendChild(view.render());
    } else if (this.activeSubView === 'active_sessions') {
      const view = new ActiveSessionView({
        ...opts,
        onClose: () => {
          this.activeSubView = 'floor';
          this.mountSubView(session);
        }
      });
      mount.appendChild(view.render());
    }
  }

  renderKitchenTower(mount, session, opts) {
    if (!this.kitchenActiveTab) this.kitchenActiveTab = 'catalog';

    const renderView = () => {
      mount.innerHTML = `
        <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:20px; padding-bottom:40px;">
          <!-- Kitchen Top Cockpit Header -->
          <div class="card" style="background:var(--bg-surface-1); padding:20px; border:1px solid var(--border-subtle);">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px;">
              <div>
                <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">👨‍🍳 CHEF WORKSPACE</div>
                <h2 style="font-size:1.75rem; margin-top:2px; margin-bottom:0;">👨‍🍳 Chef & Kitchen Operations Tower</h2>
                <div style="font-size:0.875rem; color:var(--text-muted); margin-top:4px;">
                  End-to-end culinary operations: Menu catalog, Recipe costing, Preparation BOM manufacturing, Operational stock view & Analytics.
                </div>
              </div>
              <div style="display:flex; align-items:center; gap:12px;">
                <button class="btn-primary btn-goto-kds" style="padding:10px 18px; font-weight:700; background:var(--status-danger);">
                  🔥 Open Live KDS Screen
                </button>
              </div>
            </div>

            <!-- Tab Navigation Bar (5 Tabs) -->
            <div style="display:flex; gap:8px; margin-top:20px; border-top:1px solid var(--border-subtle); padding-top:16px; flex-wrap:wrap;">
              <button class="btn-kitchen-tab ${this.kitchenActiveTab === 'catalog' ? 'active' : ''}" data-tab="catalog" style="padding:10px 20px; font-weight:700; font-size:0.9rem; border-radius:8px; cursor:pointer; background:${this.kitchenActiveTab === 'catalog' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.kitchenActiveTab === 'catalog' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                📋 1. Menu Catalog & KOTs
              </button>
              <button class="btn-kitchen-tab ${this.kitchenActiveTab === 'recipes' ? 'active' : ''}" data-tab="recipes" style="padding:10px 20px; font-weight:700; font-size:0.9rem; border-radius:8px; cursor:pointer; background:${this.kitchenActiveTab === 'recipes' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.kitchenActiveTab === 'recipes' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                🍳 2. Recipe BOMs & Costing
              </button>
              <button class="btn-kitchen-tab ${this.kitchenActiveTab === 'production' ? 'active' : ''}" data-tab="production" style="padding:10px 20px; font-weight:700; font-size:0.9rem; border-radius:8px; cursor:pointer; background:${this.kitchenActiveTab === 'production' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.kitchenActiveTab === 'production' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                🥘 3. Production Engine
              </button>
              <button class="btn-kitchen-tab ${this.kitchenActiveTab === 'stock' ? 'active' : ''}" data-tab="stock" style="padding:10px 20px; font-weight:700; font-size:0.9rem; border-radius:8px; cursor:pointer; background:${this.kitchenActiveTab === 'stock' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.kitchenActiveTab === 'stock' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                📦 4. Kitchen Inventory
              </button>
              <button class="btn-kitchen-tab ${this.kitchenActiveTab === 'reports' ? 'active' : ''}" data-tab="reports" style="padding:10px 20px; font-weight:700; font-size:0.9rem; border-radius:8px; cursor:pointer; background:${this.kitchenActiveTab === 'reports' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.kitchenActiveTab === 'reports' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                📊 5. Kitchen Reports
              </button>
            </div>
          </div>

          <!-- Active Subtab Content Body -->
          <main id="kitchen-subtab-body"></main>
        </div>
      `;

      const body = mount.querySelector('#kitchen-subtab-body');
      if (this.kitchenActiveTab === 'catalog') {
        const view = new KitchenMenuView(opts);
        if (typeof view.render === 'function') view.render(body, session);
      } else if (this.kitchenActiveTab === 'recipes') {
        const view = new KitchenRecipeView(opts);
        if (typeof view.render === 'function') view.render(body, session);
      } else if (this.kitchenActiveTab === 'production') {
        const view = new KitchenProductionView(opts);
        if (typeof view.render === 'function') view.render(body, session);
      } else if (this.kitchenActiveTab === 'stock') {
        const view = new KitchenInventoryView(opts);
        if (typeof view.render === 'function') view.render(body, session);
      } else if (this.kitchenActiveTab === 'reports') {
        const view = new KitchenReportsView(opts);
        if (typeof view.render === 'function') view.render(body, session);
      }

      mount.querySelectorAll('.btn-kitchen-tab').forEach(btn => {
        btn.addEventListener('click', () => {
          this.kitchenActiveTab = btn.dataset.tab;
          renderView();
        });
      });

      const gotoKdsBtn = mount.querySelector('.btn-goto-kds');
      if (gotoKdsBtn) {
        gotoKdsBtn.addEventListener('click', () => {
          this.activeSubView = 'kds';
          this.renderWorkspace(session);
        });
      }
    };

    renderView();
  }

  renderKDSWorkspace(mount, session) {
    if (this.currentKDSView && typeof this.currentKDSView.destroy === 'function') {
      this.currentKDSView.destroy();
    }
    this.currentKDSView = new KitchenDisplaySystemView({
      authEngine: this.authEngine,
      onExit: () => {
        this.activeSubView = 'kitchen';
        const s = this.authEngine.getCurrentSession();
        this.renderWorkspace(s);
      }
    });
    this.currentKDSView.render(mount);
  }

  renderMainOverview(session) {
    const el = document.createElement('div');
    el.className = 'flex-col gap-lg animate-fade-in';
    el.innerHTML = `
      <div class="card flex items-center justify-between" style="border-left:4px solid var(--accent-primary);">
        <div>
          <h2 style="font-size:1.5rem;">Welcome back, ${session.employeeName}!</h2>
          <p style="color:var(--text-muted); font-size:0.875rem; margin-top:4px;">You are clocked into the ${session.workspace.toUpperCase()} workspace on terminal ${session.deviceId || getDeviceId()}.</p>
        </div>
        <span class="badge badge-success">ACTIVE SHIFT</span>
      </div>

      <div class="grid grid-cols-3 gap-md">
        <div class="card">
          <div style="font-size:0.875rem; color:var(--text-muted);">Assigned Workspace</div>
          <div style="font-size:1.5rem; font-weight:700; margin-top:4px; text-transform:capitalize;">${session.workspace}</div>
        </div>
        <div class="card">
          <div style="font-size:0.875rem; color:var(--text-muted);">Current Role</div>
          <div style="font-size:1.5rem; font-weight:700; margin-top:4px;">${session.roleName}</div>
        </div>
        <div class="card">
          <div style="font-size:0.875rem; color:var(--text-muted);">Automatic Attendance</div>
          <div style="font-size:1.5rem; font-weight:700; color:var(--status-success); margin-top:4px;">Clocked In</div>
        </div>
      </div>
    `;
    return el;
  }

  handleSessionLocked(payload) {
    // After lockSession() the active session is cleared, so prefer the snapshot
    // published with the SESSION_LOCKED event; fall back to the current session
    // (manual lock path) and guard against double overlays.
    const session = (payload && (payload.session || payload)) || this.authEngine.getCurrentSession();
    if (!session || this.lockScreenComponent) return;

    const lockView = new LockScreenView({
      session,
      authEngine: this.authEngine,
      onUnlock: (newSession, isOverride) => {
        this.lockScreenComponent = null;
        this.render();
      }
    });

    this.lockScreenComponent = lockView.render();
    if (typeof document !== 'undefined') {
      document.body.appendChild(this.lockScreenComponent);
    }
  }

  showToast(payload) {
    if (typeof document === 'undefined') return;
    const toast = document.createElement('div');
    toast.className = 'badge badge-info animate-fade-in';
    toast.style.cssText = 'position:fixed; bottom:20px; right:20px; z-index:10000; padding:12px 20px; box-shadow:var(--shadow-lg); background:var(--bg-surface-2); border:1px solid var(--accent-primary);';
    toast.innerHTML = `<strong>${payload.title || 'Notification'}:</strong> ${payload.message || ''}`;

    document.body.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 4000);
  }
}
