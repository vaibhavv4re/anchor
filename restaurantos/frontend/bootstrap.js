import { createPlatformContainer } from '../../businessos/platform/platformContainer.js';
import { createApplicationContainer } from '../../businessos/platform/container/applicationContainer.js';
import { runtimeConfig } from '../../businessos/platform/cloud/runtimeConfig.js';
import { telemetryCollector } from '../../businessos/platform/observability/telemetryCollector.js';
import { healthMonitor } from '../../businessos/platform/health/healthMonitor.js';
import { systemConfigStore } from '../../businessos/platform/config/systemConfigStore.js';
import { getDeviceId } from '../../businessos/platform/metadata/entityMetadata.js';
import { LanDataAdapter } from '../../businessos/platform/data/adapters/lanDataAdapter.js';
import { LanRealtimeClient } from '../../businessos/platform/realtime/lanRealtimeClient.js';
import { ApplicationShell } from './app.js';

/**
 * RestaurantOS Modular Application Bootstrap Entry Point.
 *
 * Assembles the full runtime composition graph:
 * PlatformContainer -> DataGateway -> 14 Repositories -> ApplicationContainer -> ApplicationShell
 */

/**
 * Instantiates the complete modular application runtime graph.
 * @param {Object} options Configuration overrides for platform and application containers.
 * @returns {{ platform: Object, application: Object, shell: ApplicationShell }}
 */
export function createApplication(options = {}) {
  const lanMode = options.lanMode !== undefined ? Boolean(options.lanMode) : runtimeConfig.isLanModeEnabled();
  const platformOverrides = { ...(options.platform || options) };
  if (lanMode) {
    if (!platformOverrides.cloudAdapter) platformOverrides.cloudAdapter = new LanDataAdapter();
    if (!platformOverrides.realtime) platformOverrides.realtime = new LanRealtimeClient();
  }
  const platform = options.platformContainer || createPlatformContainer(platformOverrides);
  const application = options.applicationContainer || createApplicationContainer({
    platformContainer: platform,
    ...options.application
  });

  const shell = new ApplicationShell({
    container: application,
    appDependencies: application.appDependencies
  });

  return {
    platform,
    application,
    shell
  };
}

/**
 * Bootstraps and initializes the modular application shell with diagnostic loggers.
 * @param {Object} options Configuration overrides.
 * @returns {ApplicationShell} Initialized ApplicationShell instance.
 */
export function startModularApp(options = {}) {
  const lanMode = options.lanMode !== undefined ? Boolean(options.lanMode) : runtimeConfig.isLanModeEnabled();
  // F2 fix - restore the authenticated session BEFORE any network call so the
  // very first cloud read/write carries the tenant JWT instead of the anon key
  // (which forced RLS denies). Must be the first platform action.
  const restoredToken = runtimeConfig.hydrateAccessToken();
  if (restoredToken) {
    console.log('🔑 [Bootstrap] Restored authenticated session from storage on reload.');
  }

  const appGraph = createApplication(options);

  if (typeof window !== 'undefined') {
    window.__APP__ = appGraph;
    console.log('🚀 [Anchor Modular Runtime] Initialized successfully.');
    console.log('💡 Access global app graph in devtools via: window.__APP__');

    if (lanMode && appGraph.platform?.services?.offlineStore?.setCollection) {
      for (const staleCol of ['offline_journal', 'table_sessions', 'orders', 'tickets', 'bill_revisions', 'invoices', 'payments', 'table_runtime_states']) {
        appGraph.platform.services.offlineStore.setCollection(staleCol, []);
      }
    }

    // Trigger background cloud collection hydration for all tenant domain collections
    const HYDRATE_SET = [
      'tenants', 'identities', 'employees', 'roles',
      'tables_master', 'dining_areas', 'menu_catalog',
      'inventory', 'suppliers', 'storage_locations',
      'stock_balances', 'purchase_orders', 'goods_receipt_notes',
      'inventory_requests', 'inventory_categories', 'inventory_uoms',
      'stock_issues', 'stock_transfers', 'stock_adjustments', 'stock_counts',
      'supplier_catalog', 'devices', 'system_config',
      // Kitchen domain collections
      'kitchen_menu_items', 'recipes', 'recipe_ingredients', 'orders',
      'production_batches', 'stock_transactions', 'stock_requisitions',
      // Billing & Session domain collections (Cashier & Waiter Realtime Synchronization)
      // NOTE: 'offline_journal' is intentionally EXCLUDED. It is this device's local
      // retry queue (durable, per-device state), NOT shared cloud data. Hydrating it
      // from the cloud offline_journal table replaced pending local jobs with another
      // device's history, silently dropping unsynced writes (e.g. a finalized bill)
      // and un-protecting their rows on refresh - which made bills vanish.
      'table_sessions', 'bill_revisions', 'invoices', 'payments', 'session_audit_logs',
      // Retail (Wine Store) domain - POS catalogue reads MUST come from live cloud
      // rows (retail_products), never seeded mock data. Stock itself is shared with
      // the main inventory core (stock_balances @ LOC-RETAIL).
      'retail_products', 'retail_sales', 'cash_registers', 'register_transactions', 'retail_categories',
      // Manager shift register lifecycle - cloud-backed so a register opened on
      // one screen is visible on every other screen (multi-screen parity).
      'shift_registers',
      // Attendance / timesheet - cloud-backed so a clock-in on one device shows
      // on the manager's screen on another device (Phase 4 cross-device parity).
      'attendance',
      // Fiscal config (single source of truth for the Food/Bar tax split) - read-only
      // under RLS pre-login, so every device resolves the same tax categories.
      'tax_configurations',
      // Offers & promotions - tenant-scoped pricing timelines hydrated on every
      // device so menu overlay and bill snapshots use the same definitions.
      'offers'
    ];

    const ROLE_RESTRICTED_HYDRATE = {
      'role-cashier': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'menu_catalog', 'inventory', 'storage_locations', 'stock_balances',
        'inventory_categories', 'inventory_uoms', 'kitchen_menu_items', 'orders',
        'table_sessions', 'bill_revisions', 'invoices', 'payments', 'session_audit_logs',
        'retail_products', 'retail_sales', 'cash_registers', 'register_transactions',
        'retail_categories', 'shift_registers', 'tax_configurations', 'offers'
      ]),
      'role-waiter': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'menu_catalog', 'kitchen_menu_items', 'inventory_categories', 'inventory_uoms',
        'storage_locations', 'orders', 'table_sessions', 'bill_revisions', 'invoices',
        'tax_configurations', 'offers'
      ]),
      'role-chef': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'menu_catalog', 'kitchen_menu_items', 'inventory', 'recipes', 'recipe_ingredients',
        'stock_balances', 'production_batches', 'inventory_requests', 'stock_requisitions',
        'inventory_categories', 'inventory_uoms', 'storage_locations', 'orders',
        'table_sessions', 'tax_configurations', 'offers'
      ]),
      'role-bartender': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'menu_catalog', 'kitchen_menu_items', 'inventory', 'recipes', 'recipe_ingredients',
        'stock_balances', 'production_batches', 'inventory_requests', 'stock_requisitions',
        'inventory_categories', 'inventory_uoms', 'storage_locations', 'orders',
        'table_sessions', 'tax_configurations', 'offers'
      ]),
      'role-retail-manager': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'inventory', 'storage_locations', 'stock_balances', 'inventory_requests',
        'stock_requisitions', 'inventory_categories', 'inventory_uoms', 'retail_products',
        'retail_sales', 'retail_categories', 'tax_configurations', 'offers'
      ]),
      'role-inventory': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'menu_catalog', 'inventory', 'suppliers', 'storage_locations', 'stock_balances',
        'purchase_orders', 'goods_receipt_notes', 'inventory_requests', 'inventory_categories',
        'inventory_uoms', 'stock_issues', 'stock_transfers', 'stock_adjustments',
        'stock_counts', 'supplier_catalog', 'kitchen_menu_items', 'recipes',
        'recipe_ingredients', 'production_batches', 'stock_transactions',
        'stock_requisitions', 'retail_products', 'retail_categories', 'tax_configurations', 'offers'
      ]),
      'role-ca': new Set([
        'tenants', 'identities', 'employees', 'roles', 'tables_master', 'dining_areas',
        'menu_catalog', 'inventory', 'suppliers', 'storage_locations', 'stock_balances',
        'purchase_orders', 'goods_receipt_notes', 'inventory_categories', 'inventory_uoms',
        'supplier_catalog', 'kitchen_menu_items', 'recipes', 'recipe_ingredients',
        'stock_transactions', 'table_sessions', 'bill_revisions', 'invoices', 'payments',
        'session_audit_logs', 'retail_products', 'retail_sales', 'cash_registers',
        'register_transactions', 'retail_categories', 'shift_registers', 'tax_configurations', 'offers'
      ])
    };

    const getHydrateSetForRole = (roleId) => {
      const normalized = String(roleId || '').trim().toLowerCase();
      if (!normalized || ['role-manager', 'role-admin', 'role-owner', 'role-superadmin'].includes(normalized)) {
        return HYDRATE_SET;
      }
      const allow = ROLE_RESTRICTED_HYDRATE[normalized];
      return allow ? HYDRATE_SET.filter(col => allow.has(col)) : HYDRATE_SET.filter(col => ROLE_RESTRICTED_HYDRATE['role-waiter'].has(col));
    };

    const dg = appGraph.platform.dataGateway;
    if (dg && typeof dg.hydrateCollections === 'function') {
      // Collections readable with the public anon key even pre-login (read-only
      // under RLS). Business collections (orders/sessions/bills) need the JWT.
      const CONFIG_SET = [
        'tenants', 'identities', 'roles', 'devices', 'system_config',
        'inventory_categories', 'inventory_uoms', 'storage_locations',
        'suppliers', 'tax_configurations'
      ];

      const hydrate = (tenantId, roleId = null) => dg.hydrateCollections(getHydrateSetForRole(roleId), tenantId || 'tenant_h0qc7wf')
        .then(res => {
          console.log('☁️ [DataGateway] Pre-hydrated domain collections from cloud:', Object.keys(res));
          if (lanMode && appGraph.platform.eventBus) {
            appGraph.platform.eventBus.publish('data:changed', { source: 'lan-boot-hydrate' });
          }
        })
        .catch(err => console.warn('⚠️ [DataGateway] Hydration fallback notice:', err.message || err));

      const hydrateConfig = (tenantId) => dg.hydrateCollections(CONFIG_SET, tenantId || 'tenant_h0qc7wf')
        .then(res => console.log('☁️ [DataGateway] Hydrated anon-readable config collections:', Object.keys(res)))
        .catch(err => console.warn('⚠️ [DataGateway] Config hydration fallback notice:', err.message || err));

      // Boot warm-up: if a session JWT was restored, do the full authenticated
      // hydrate immediately (fresh browser now sees persisted business data).
      // Otherwise only pull the anon-readable config so the shell has menu/tax
      // structure, and DEFER the business hydrate to auth:session_started.
      if (restoredToken) {
        const restoredSession = appGraph.platform.authEngine?.getCurrentSession?.();
        hydrate(restoredSession?.tenantId || 'tenant_h0qc7wf', restoredSession?.roleId || null);
        if (lanMode && appGraph.platform.realtime && typeof appGraph.platform.realtime.connect === 'function') {
          appGraph.platform.realtime.connect();
        }
      } else if (!lanMode) {
        hydrateConfig('tenant_h0qc7wf');
      }

      // Stage 1B NON-BREAKING GATE: once RLS is enabled, tenant business reads
      // require the session JWT. Re-hydrate with the authenticated tenant on
      // login so every workspace populates correctly.
      if (appGraph.platform.eventBus && typeof appGraph.platform.eventBus.subscribe === 'function') {
        appGraph.platform.eventBus.subscribe('auth:session_started', (envelope) => {
          const session = (envelope && envelope.payload) ? envelope.payload : envelope;
          hydrate(session && session.tenantId, session && session.roleId);
          if (appGraph.platform.realtime && typeof appGraph.platform.realtime.connect === 'function') {
            appGraph.platform.realtime.connect({ force: true });
          }
        });
        appGraph.platform.eventBus.subscribe('auth:session_locked', () => {
          if (appGraph.platform.realtime && typeof appGraph.platform.realtime.disconnect === 'function') {
            appGraph.platform.realtime.disconnect();
          }
        });

        if (lanMode && typeof dg.refreshForWorkspace === 'function') {
          const LAN_EVENT_COLLECTIONS = {
            FLOOR_UPDATED: ['dining_areas', 'tables_master', 'table_sessions'],
            ORDER_CONFIRMED: ['table_sessions', 'orders', 'tickets', 'production_tickets'],
            ORDER_UPDATED: ['table_sessions', 'orders', 'tickets', 'production_tickets'],
            TICKET_UPDATED: ['tickets', 'production_tickets', 'orders', 'table_sessions'],
            BILL_GENERATED: ['table_sessions', 'bill_revisions', 'orders'],
            SESSION_SETTLED: ['table_sessions', 'bill_revisions', 'invoices', 'payments'],
            STAFF_UPDATED: ['employees', 'identities', 'roles']
          };
          let pendingCols = new Set();
          let pendingEvents = [];
          let flushTimer = null;

          const flushLanRealtime = async (tId) => {
            const cols = Array.from(pendingCols);
            const evts = pendingEvents.slice();
            pendingCols.clear();
            pendingEvents = [];
            flushTimer = null;
            if (!cols.length) return;
            await Promise.all(cols.map(col => dg.getCollection(col, tId).catch(() => null)));
            appGraph.platform.eventBus.publish('data:changed', {
              collection: cols[0],
              collections: cols,
              source: 'workspace_refresh:lan-realtime'
            });
            if (evts.some(e => e.eventType === 'TICKET_UPDATED' || e.eventType === 'ORDER_UPDATED')) {
              const last = evts[evts.length - 1];
              appGraph.platform.eventBus.publish('ticket:status_changed', last.payload || last);
            }
            if (evts.some(e => e.eventType === 'BILL_GENERATED')) {
              const last = evts[evts.length - 1];
              appGraph.platform.eventBus.publish('bill:revision:created', last.payload || last);
            }
            if (evts.some(e => e.eventType === 'SESSION_SETTLED')) {
              const last = evts[evts.length - 1];
              appGraph.platform.eventBus.publish('bill:settled', last.payload || last);
            }
          };

          appGraph.platform.eventBus.subscribe('lan:realtime_event', (envelope) => {
            const evt = (envelope && envelope.payload) ? envelope.payload : envelope;
            let cols = LAN_EVENT_COLLECTIONS[evt && evt.eventType];
            if (!cols && evt && evt.eventType === 'COLLECTION_UPDATED') {
              const colName = evt.collection || evt.payload?.collection;
              if (colName) cols = [colName];
            }
            if (!cols) return;
            cols.forEach(c => pendingCols.add(c));
            pendingEvents.push(evt);
            const session = appGraph.platform.authEngine && typeof appGraph.platform.authEngine.getCurrentSession === 'function'
              ? appGraph.platform.authEngine.getCurrentSession()
              : null;
            const tId = (session && session.tenantId) || (evt && evt.tenantId) || 'tenant_h0qc7wf';
            if (flushTimer) clearTimeout(flushTimer);
            flushTimer = setTimeout(() => { flushLanRealtime(tId).catch(() => {}); }, 80);
          });
        }
      }
    }
  }

  appGraph.shell.init();

  // Observability Control Center - silent telemetry capture. Guarded so a
  // capture failure can NEVER affect the running app, and skipped entirely when
  // the tenant config sets tier `off`. Health + config are injected here so the
  // collector stays decoupled and Node-testable.
  try {
    telemetryCollector.init(appGraph.platform.eventBus, {
      deviceId: getDeviceId(),
      getObservabilitySection: () => systemConfigStore.getSection('observability'),
      healthProvider: () => healthMonitor.getSystemHealth()
    });
  } catch (e) {
    console.warn('[Bootstrap] Observability collector init skipped:', e && e.message);
  }

  return appGraph.shell;
}
