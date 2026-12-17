import { offlineStore as globalOfflineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';

/**
 * KitchenInventoryView.js
 * Tab 5 of Kitchen Workspace — 📦 Kitchen Inventory View
 *
 * Provides operational inventory visibility for cooking staff, low-stock reorder triggers,
 * location breakdown ("Where is it?"), and stock request lifecycle tracking.
 *
 * READ-ONLY PROJECTION of Inventory Manager's stock balances & transactions.
 * STRICT BOUNDARY: No item creation, no price editing, no PO/GRN, no manual adjustments.
 */

export class KitchenInventoryView {
  constructor(deps = {}) {
    this.dataGateway = deps.dataGateway || (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform ? window.__APP__.platform.dataGateway : null);
    this.offlineStore = deps.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : globalOfflineStore);
    this.eventBus = deps.platformEventBus || deps.eventBus || (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform ? window.__APP__.platform.eventBus : null) || platformEventBus;

    this.activeTab = 'OVERVIEW'; // 'OVERVIEW' | 'AVAILABLE' | 'LOW_STOCK' | 'REQUESTS'
    this.searchQuery = '';
    this.statusFilter = 'ALL'; // 'ALL' | 'IN_STOCK' | 'LOW' | 'OUT'
    this.categoryFilter = 'ALL';
    this.reqSearchQuery = '';
    this.reqStatusFilter = 'ALL'; // 'ALL' | 'PENDING' | 'COMPLETED'
    this.typeFilter = 'ALL';
    this.locationModalItem = null;
    this.requestModalItem = null;
    this.requestDetailModalItem = null;
  }

  _getCollection(name, tenantId) {
    const store = this.offlineStore || globalOfflineStore;
    let list = [];
    if (store && typeof store.getCollection === 'function') {
      list = store.getCollection(name, tenantId) || [];
    }
    if ((!list || list.length === 0) && this.dataGateway && typeof this.dataGateway.getCachedCollection === 'function') {
      list = this.dataGateway.getCachedCollection(name, tenantId) || [];
    }
    if ((!list || list.length === 0) && typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform && window.__APP__.platform.dataGateway) {
      list = window.__APP__.platform.dataGateway.getCachedCollection(name, tenantId) || [];
    }
    return list || [];
  }

  // --- MAIN RENDER FUNCTION ---
  render(container, session) {
    this._container = container;
    this._session = session;
    const tenantId = session ? session.tenantId : null;

    if (!this._subscribedEvents) {
      this._subscribedEvents = true;
      const refresh = () => {
        if (this._container && (typeof document === 'undefined' || !document.body || document.body.contains(this._container))) {
          this.render(this._container, this._session);
        }
      };
      if (this.eventBus && typeof this.eventBus.subscribe === 'function') {
        this.eventBus.subscribe('stock:balance:updated', refresh);
      }
    }

    const renderHTML = () => {
      const enrichedAll = this.getEnrichedInventory(tenantId);
      const availCount = enrichedAll.filter(i => i.currentStock > 0).length;
      const lowCount = enrichedAll.filter(i => i.isLowStock || i.isOutOfStock).length;
      const pendingReqCount = this.getPendingRequestCount(tenantId);

      container.innerHTML = `
        <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:16px;">
          <!-- Header Cockpit -->
          <div class="card" style="background:var(--bg-surface-1); padding:18px 20px; border:1px solid var(--border-subtle);">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
              <div>
                <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">👨‍🍳 CHEF WORKSPACE — TAB 5</div>
                <h2 style="font-size:1.5rem; margin-top:2px; margin-bottom:0;">📦 Kitchen Operational Inventory</h2>
                <div style="font-size:0.84rem; color:var(--text-muted); margin-top:4px;">
                  Live Kitchen Store (<code>LOC-KITCHEN</code>) stock visibility, Main Store availability, and replenishment requests.
                </div>
              </div>
              <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                <span class="badge badge-info" style="font-size:0.8rem; padding:6px 12px; font-weight:700;">🔒 Store Read-Only View</span>
                <button type="button" class="btn-primary btn-open-request-modal" data-code="" style="padding:8px 14px; font-size:0.84rem; font-weight:700;">📩 Request Stock</button>
              </div>
            </div>

            <!-- Subtab Navigation -->
            <div style="display:flex; gap:8px; margin-top:14px; border-top:1px solid var(--border-subtle); padding-top:12px; flex-wrap:wrap;">
              <button class="btn-subtab ${this.activeTab === 'OVERVIEW' ? 'active-subtab' : ''}" data-tab="OVERVIEW" style="padding:8px 14px; font-size:0.84rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.activeTab === 'OVERVIEW' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.activeTab === 'OVERVIEW' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                📊 Overview (${enrichedAll.length})
              </button>
              <button class="btn-subtab ${this.activeTab === 'AVAILABLE' ? 'active-subtab' : ''}" data-tab="AVAILABLE" style="padding:8px 14px; font-size:0.84rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.activeTab === 'AVAILABLE' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.activeTab === 'AVAILABLE' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                🟢 Available Stock (${availCount})
              </button>
              <button class="btn-subtab ${this.activeTab === 'LOW_STOCK' ? 'active-subtab' : ''}" data-tab="LOW_STOCK" style="padding:8px 14px; font-size:0.84rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.activeTab === 'LOW_STOCK' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.activeTab === 'LOW_STOCK' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                ⚠️ Low / Out (${lowCount})
              </button>
              <button class="btn-subtab ${this.activeTab === 'REQUESTS' ? 'active-subtab' : ''}" data-tab="REQUESTS" style="padding:8px 14px; font-size:0.84rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.activeTab === 'REQUESTS' ? 'var(--accent-primary)' : 'var(--bg-surface-2)'}; color:${this.activeTab === 'REQUESTS' ? '#fff' : 'var(--text-primary)'}; border:1px solid var(--border-subtle);">
                📩 Stock Requests ${pendingReqCount > 0 ? `<span class="badge badge-warning" style="margin-left:4px; font-size:0.7rem;">${pendingReqCount} pending</span>` : ''}
              </button>
            </div>
          </div>

          <!-- Main Body Container -->
          <main id="kitchen-inventory-body">
            ${this.renderActiveTabContent(session, tenantId, enrichedAll)}
          </main>
        </div>

        <!-- Location Modal Drawer ("Where is it?") -->
        ${this.locationModalItem ? this.renderLocationModalHTML(tenantId) : ''}

        <!-- Stock Request Modal -->
        ${(this.requestModalItem || this._openRequestModal) ? this.renderRequestModalHTML(tenantId) : ''}

        <!-- Request Details / Audit Modal -->
        ${this.requestDetailModalItem ? this.renderRequestAuditModalHTML(tenantId) : ''}
      `;

      this.bindEvents(container, session, tenantId);
    };

    renderHTML();
  }

  // --- DATA COMPUTATION ---
  _isActiveInventoryItem(item) {
    const st = String(item?.status || 'ACTIVE').toUpperCase();
    return st !== 'ARCHIVED' && st !== 'INACTIVE';
  }

  _isBarInventoryItem(item) {
    const code = String(item?.itemCode || item?.item_code || '').toUpperCase();
    const cat = String(item?.categoryCode || item?.category_code || item?.category || item?.itemType || item?.item_type || '').toUpperCase();
    const loc = String(item?.defaultLocationCode || item?.default_location_code || '').toUpperCase();
    return code.startsWith('BAR') || loc === 'LOC-BAR' || /(LIQUOR|SPIRIT|BEER|WINE|WHISKY|VODKA|GIN|RUM|BAR_)/i.test(cat);
  }

  _resolveKitchenLocationCodes(tenantId) {
    const locs = this._getCollection('storage_locations', tenantId);
    const matched = locs
      .filter(l => {
        const code = String(l.locationCode || l.location_code || '').toUpperCase();
        const name = String(l.locationName || l.location_name || '').toLowerCase();
        return code === 'LOC-KITCHEN' || name.includes('kitchen');
      })
      .map(l => String(l.locationCode || l.location_code || '').toUpperCase())
      .filter(Boolean);
    return new Set(matched.length ? matched : ['LOC-KITCHEN']);
  }

  _getKitchenRequests(tenantId) {
    const requests = this._getCollection('inventory_requests', tenantId) || [];
    return requests
      .filter(r => {
        const to = String(r.toLocationCode || r.to_location_code || '').toUpperCase();
        const dept = String(r.department || '').toLowerCase();
        return to === 'LOC-KITCHEN' || dept === 'kitchen';
      })
      .sort((a, b) => new Date(b.createdAt || b.created_at || 0) - new Date(a.createdAt || a.created_at || 0));
  }

  getEnrichedInventory(tenantId) {
    const items = this._getCollection('inventory', tenantId)
      .filter(item => this._isActiveInventoryItem(item) && !this._isBarInventoryItem(item));
    const balances = this._getCollection('stock_balances', tenantId);
    const kitchenLocCodes = this._resolveKitchenLocationCodes(tenantId);
    const pendingReqByCode = new Map();
    this._getKitchenRequests(tenantId).forEach(r => {
      const st = String(r.status || '').toUpperCase();
      if (st === 'PENDING' || st === 'PENDING_FULFILLMENT' || st === 'APPROVED') {
        const code = String(r.itemCode || r.item_code || '').toUpperCase();
        if (code && !pendingReqByCode.has(code)) pendingReqByCode.set(code, r);
      }
    });

    return items.map(item => {
      const code = String(item.itemCode || item.item_code || item.id || '');
      const name = item.itemName || item.item_name || 'Ingredient';
      const category = item.categoryCode || item.category_code || item.category || 'GENERAL';
      const baseUom = item.baseUom || item.base_uom || 'KG';
      const itemType = (item.itemType || item.item_type || '').toUpperCase();

      const itemBals = balances.filter(b => {
        const iMatch = String(b.itemCode || b.item_code || b.itemId || b.id) === code;
        const tMatch = !tenantId || b.tenantId === tenantId || b.tenant_id === tenantId;
        return iMatch && tMatch;
      });
      const kitchenBals = itemBals.filter(b => {
        const loc = String(b.locationCode || b.location_code || b.data?.locationCode || '').toUpperCase();
        return kitchenLocCodes.has(loc);
      });
      const currentStock = kitchenBals.reduce(
        (sum, b) => sum + (parseFloat(b.quantity !== undefined ? b.quantity : (b.data?.quantity || 0)) || 0),
        0
      );
      const mainWarehouseStock = itemBals
        .filter(b => String(b.locationCode || b.location_code || b.data?.locationCode || '').toUpperCase() === 'LOC-MWH')
        .reduce((sum, b) => sum + (parseFloat(b.quantity !== undefined ? b.quantity : (b.data?.quantity || 0)) || 0), 0);

      const reorderLevel = parseFloat(item.reorderLevel || item.reorder_level) || 0;
      const isOutOfStock = currentStock <= 0;
      const isLowStock = reorderLevel > 0 && currentStock <= reorderLevel;
      const pendingRequest = pendingReqByCode.get(code.toUpperCase()) || null;

      return {
        id: item.id || code,
        code,
        name,
        category,
        baseUom,
        itemType,
        isSemiFinished: itemType.includes('SEMI') || itemType.includes('PREP'),
        currentStock,
        mainWarehouseStock,
        reorderLevel,
        isOutOfStock,
        isLowStock,
        pendingRequest,
        locationsCount: kitchenBals.length,
        lastUpdated: item.updatedAt || item.createdAt || new Date().toISOString()
      };
    }).sort((a, b) => {
      if ((b.currentStock > 0 ? 1 : 0) !== (a.currentStock > 0 ? 1 : 0)) return (b.currentStock > 0 ? 1 : 0) - (a.currentStock > 0 ? 1 : 0);
      if ((b.pendingRequest ? 1 : 0) !== (a.pendingRequest ? 1 : 0)) return (b.pendingRequest ? 1 : 0) - (a.pendingRequest ? 1 : 0);
      return a.name.localeCompare(b.name);
    });
  }

  getLowStockCount(tenantId) {
    const enriched = this.getEnrichedInventory(tenantId);
    return enriched.filter(i => i.isLowStock || i.isOutOfStock).length;
  }

  getPendingRequestCount(tenantId) {
    return this._getKitchenRequests(tenantId).filter(r => ['PENDING', 'PENDING_FULFILLMENT', 'APPROVED'].includes(String(r.status || '').toUpperCase())).length;
  }

  _filterItems(enriched, { includeStatus = false } = {}) {
    const q = String(this.searchQuery || '').toLowerCase().trim();
    const cat = String(this.categoryFilter || 'ALL');
    return enriched.filter(i => {
      if (cat !== 'ALL' && i.category !== cat) return false;
      if (includeStatus) {
        if (this.statusFilter === 'IN_STOCK' && i.currentStock <= 0) return false;
        if (this.statusFilter === 'LOW' && !(i.isLowStock && !i.isOutOfStock)) return false;
        if (this.statusFilter === 'OUT' && !i.isOutOfStock) return false;
      }
      if (q && !i.name.toLowerCase().includes(q) && !i.code.toLowerCase().includes(q) && !i.category.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }

  _renderFilterToolbar(enriched, { showStatusChips = true } = {}) {
    const categories = [...new Set(enriched.map(i => i.category).filter(Boolean))].sort();
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
        <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
          ${showStatusChips ? `
            <button type="button" class="btn-secondary btn-status-chip" data-status="ALL" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.statusFilter === 'ALL' ? 'border-color:var(--accent-primary); color:var(--accent-primary);' : ''}">All</button>
            <button type="button" class="btn-secondary btn-status-chip" data-status="IN_STOCK" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.statusFilter === 'IN_STOCK' ? 'border-color:var(--status-success); color:var(--status-success);' : ''}">🟢 In Stock</button>
            <button type="button" class="btn-secondary btn-status-chip" data-status="LOW" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.statusFilter === 'LOW' ? 'border-color:var(--status-warning); color:var(--status-warning);' : ''}">⚠️ Low</button>
            <button type="button" class="btn-secondary btn-status-chip" data-status="OUT" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.statusFilter === 'OUT' ? 'border-color:var(--status-danger); color:var(--status-danger);' : ''}">🔴 Out of Stock</button>
          ` : ''}
        </div>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
          <select id="sel-cat-filter" style="padding:7px 10px; border-radius:6px; font-size:0.82rem; border:1px solid var(--border-subtle); max-width:190px;">
            <option value="ALL">All Categories (${categories.length})</option>
            ${categories.map(c => `<option value="${c}" ${this.categoryFilter === c ? 'selected' : ''}>${c.replace(/^CAT-/, '')}</option>`).join('')}
          </select>
          <input type="text" id="inp-search-inv" value="${String(this.searchQuery || '').replace(/"/g, '&quot;')}" placeholder="🔍 Search name or SKU..." style="padding:7px 12px; border-radius:6px; font-size:0.84rem; border:1px solid var(--border-subtle); width:220px;">
        </div>
      </div>
    `;
  }

  renderActiveTabContent(session, tenantId, preEnriched = null) {
    const enriched = preEnriched || this.getEnrichedInventory(tenantId);

    if (this.activeTab === 'OVERVIEW') {
      return this.renderOverviewTab(enriched, tenantId);
    } else if (this.activeTab === 'AVAILABLE') {
      return this.renderAvailableTab(enriched, tenantId);
    } else if (this.activeTab === 'LOW_STOCK') {
      return this.renderLowStockTab(enriched, tenantId);
    } else if (this.activeTab === 'REQUESTS') {
      return this.renderRequestsTab(session, tenantId);
    }
    return '';
  }

  renderOverviewTab(enriched, tenantId) {
    const totalItems = enriched.length;
    const inStockCount = enriched.filter(i => i.currentStock > 0).length;
    const lowOrOutCount = enriched.filter(i => i.isLowStock || i.isOutOfStock).length;
    const pendingCount = enriched.filter(i => i.pendingRequest).length;
    const visibleItems = this._filterItems(enriched, { includeStatus: true });

    return `
      <div style="display:flex; flex-direction:column; gap:16px;">
        <!-- Horizontal 4-Card KPI Row -->
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px;">
          <div class="card" style="background:var(--bg-surface-1); padding:14px 16px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">TOTAL KITCHEN ITEMS</div>
            <div style="font-size:1.6rem; font-weight:800; margin-top:4px;">${totalItems}</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:14px 16px; border-left:4px solid var(--status-success);">
            <div style="font-size:0.72rem; color:var(--status-success); font-weight:700;">IN KITCHEN STOCK</div>
            <div style="font-size:1.6rem; font-weight:800; color:var(--status-success); margin-top:4px;">${inStockCount}</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:14px 16px; border-left:4px solid var(--status-danger);">
            <div style="font-size:0.72rem; color:var(--status-danger); font-weight:700;">LOW / OUT OF STOCK</div>
            <div style="font-size:1.6rem; font-weight:800; color:var(--status-danger); margin-top:4px;">${lowOrOutCount}</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:14px 16px; border-left:4px solid var(--status-warning);">
            <div style="font-size:0.72rem; color:var(--status-warning); font-weight:700;">PENDING REQUESTS</div>
            <div style="font-size:1.6rem; font-weight:800; color:var(--status-warning); margin-top:4px;">${pendingCount}</div>
          </div>
        </div>

        <!-- Inventory List Card -->
        <div class="card" style="background:var(--bg-surface-1); padding:18px 20px;">
          ${this._renderFilterToolbar(enriched, { showStatusChips: true })}
          <div style="font-size:0.78rem; color:var(--text-muted); margin-bottom:10px;">Showing <strong>${visibleItems.length}</strong> of ${totalItems} kitchen ingredients</div>
          <div class="table-responsive">
            <table class="data-table" style="width:100%;">
              <thead>
                <tr style="font-size:0.75rem; color:var(--text-muted);">
                  <th>Ingredient</th>
                  <th>Category</th>
                  <th>Kitchen Stock</th>
                  <th>Main Store</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${visibleItems.length > 0 ? visibleItems.map(i => `
                  <tr>
                    <td>
                      <strong>${i.name}</strong>
                      <div style="font-size:0.74rem; color:var(--text-muted); font-family:monospace;">${i.code} · ${i.isSemiFinished ? 'Prep' : 'Raw'}</div>
                    </td>
                    <td><span class="badge badge-info" style="font-size:0.72rem;">${i.category.replace(/^CAT-/, '')}</span></td>
                    <td style="font-weight:800; color:${i.currentStock > 0 ? 'var(--status-success)' : 'var(--status-danger)'};">${i.currentStock} ${i.baseUom}</td>
                    <td style="color:${i.mainWarehouseStock > 0 ? 'var(--text-primary)' : 'var(--text-muted)'}; font-weight:600;">${i.mainWarehouseStock} ${i.baseUom}</td>
                    <td>
                      <span class="badge ${i.isOutOfStock ? 'badge-danger' : (i.isLowStock ? 'badge-warning' : 'badge-success')}" style="font-size:0.74rem;">
                        ${i.isOutOfStock ? '🔴 Out of Stock' : (i.isLowStock ? '⚠️ Low Stock' : '🟢 Available')}
                      </span>
                      ${i.pendingRequest ? `<span class="badge badge-warning" style="font-size:0.7rem; margin-left:4px;">⏳ Requested (${i.pendingRequest.requestedQuantity || i.pendingRequest.requested_quantity || ''} ${i.baseUom})</span>` : ''}
                    </td>
                    <td>
                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                        <button class="btn-secondary btn-where-is-it" data-code="${i.code}" style="padding:4px 9px; font-size:0.75rem; font-weight:600;">📍 Stock</button>
                        <button class="btn-primary btn-open-request-modal" data-code="${i.code}" style="padding:4px 9px; font-size:0.75rem; font-weight:700;">📩 Request</button>
                      </div>
                    </td>
                  </tr>
                `).join('') : `
                  <tr>
                    <td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">No matching kitchen ingredients found.</td>
                  </tr>
                `}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  renderAvailableTab(enriched, tenantId) {
    const pool = enriched.filter(i => i.currentStock > 0);
    const available = this._filterItems(pool, { showStatusChips: false });
    return `
      <div class="card" style="background:var(--bg-surface-1); padding:18px 20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
          <h3 style="font-size:1.05rem; margin:0;">🟢 Available in Kitchen (${available.length} of ${pool.length})</h3>
        </div>
        ${this._renderFilterToolbar(pool, { showStatusChips: false })}
        <div class="table-responsive">
          <table class="data-table" style="width:100%;">
            <thead>
              <tr style="font-size:0.75rem; color:var(--text-muted);">
                <th>Ingredient</th>
                <th>Category</th>
                <th>Kitchen Available</th>
                <th>Main Store</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${available.length ? available.map(i => `
                <tr>
                  <td><strong>${i.name}</strong><div style="font-size:0.74rem; color:var(--text-muted); font-family:monospace;">${i.code}</div></td>
                  <td><span class="badge badge-info" style="font-size:0.72rem;">${i.category.replace(/^CAT-/, '')}</span></td>
                  <td style="font-weight:800; color:var(--status-success);">${i.currentStock} ${i.baseUom}</td>
                  <td style="font-weight:600;">${i.mainWarehouseStock} ${i.baseUom}</td>
                  <td>
                    <span class="badge ${i.isLowStock ? 'badge-warning' : 'badge-success'}" style="font-size:0.74rem;">${i.isLowStock ? '⚠️ Low' : '🟢 Healthy'}</span>
                    ${i.pendingRequest ? `<span class="badge badge-warning" style="font-size:0.7rem; margin-left:4px;">⏳ Requested</span>` : ''}
                  </td>
                  <td>
                    <div style="display:flex; gap:6px;">
                      <button class="btn-secondary btn-where-is-it" data-code="${i.code}" style="padding:4px 9px; font-size:0.75rem;">📍 Stock</button>
                      <button class="btn-primary btn-open-request-modal" data-code="${i.code}" style="padding:4px 9px; font-size:0.75rem;">📩 Request</button>
                    </div>
                  </td>
                </tr>
              `).join('') : `
                <tr><td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">No matching ingredients currently in Kitchen stock.</td></tr>
              `}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  renderLowStockTab(enriched, tenantId) {
    const pool = enriched.filter(i => i.isLowStock || i.isOutOfStock);
    const lowStock = this._filterItems(pool, { includeStatus: false });
    return `
      <div class="card" style="background:var(--bg-surface-1); padding:18px 20px; border-top:4px solid var(--status-danger);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
          <h3 style="font-size:1.05rem; margin:0; color:var(--status-danger);">⚠️ Low &amp; Out-of-Stock Kitchen Items (${lowStock.length} of ${pool.length})</h3>
        </div>
        ${this._renderFilterToolbar(pool, { showStatusChips: false })}
        <div class="table-responsive">
          <table class="data-table" style="width:100%;">
            <thead>
              <tr style="font-size:0.75rem; color:var(--text-muted);">
                <th>Ingredient</th>
                <th>Kitchen Stock</th>
                <th>Main Store</th>
                <th>Reorder Threshold</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${lowStock.length ? lowStock.map(i => `
                <tr>
                  <td><strong>${i.name}</strong><div style="font-size:0.74rem; color:var(--text-muted); font-family:monospace;">${i.code}</div></td>
                  <td style="font-weight:800; color:var(--status-danger);">${i.currentStock} ${i.baseUom}</td>
                  <td style="font-weight:700; color:${i.mainWarehouseStock > 0 ? 'var(--status-success)' : 'var(--text-muted)'};">${i.mainWarehouseStock} ${i.baseUom}</td>
                  <td>${i.reorderLevel > 0 ? `${i.reorderLevel} ${i.baseUom}` : '—'}</td>
                  <td>
                    <span class="badge ${i.isOutOfStock ? 'badge-danger' : 'badge-warning'}" style="font-size:0.74rem;">${i.isOutOfStock ? '🔴 Out of Stock' : '⚠️ Below Reorder'}</span>
                    ${i.pendingRequest ? `<span class="badge badge-warning" style="font-size:0.7rem; margin-left:4px;">⏳ Requested</span>` : ''}
                  </td>
                  <td>
                    <button class="btn-primary btn-open-request-modal" data-code="${i.code}" style="padding:5px 11px; font-size:0.76rem; font-weight:700;">📩 Request</button>
                  </td>
                </tr>
              `).join('') : `
                <tr><td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">No matching low/out-of-stock items.</td></tr>
              `}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  renderRequestsTab(session, tenantId) {
    const allReqs = this._getKitchenRequests(tenantId);
    const q = String(this.reqSearchQuery || '').toLowerCase().trim();
    const filtered = allReqs.filter(r => {
      const st = String(r.status || '').toUpperCase();
      const isPending = ['PENDING', 'PENDING_FULFILLMENT', 'APPROVED'].includes(st);
      if (this.reqStatusFilter === 'PENDING' && !isPending) return false;
      if (this.reqStatusFilter === 'COMPLETED' && st !== 'COMPLETED') return false;
      if (q) {
        const hay = `${r.requestNumber || r.request_number || r.id || ''} ${r.itemCode || r.item_code || ''} ${r.itemName || r.item_name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return `
      <div class="card" style="background:var(--bg-surface-1); padding:18px 20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
          <h3 style="font-size:1.05rem; margin:0;">📩 Kitchen Stock Requests (${filtered.length})</h3>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <button type="button" class="btn-secondary btn-req-status-chip" data-rstatus="ALL" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.reqStatusFilter === 'ALL' ? 'border-color:var(--accent-primary); color:var(--accent-primary);' : ''}">All</button>
            <button type="button" class="btn-secondary btn-req-status-chip" data-rstatus="PENDING" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.reqStatusFilter === 'PENDING' ? 'border-color:var(--status-warning); color:var(--status-warning);' : ''}">⏳ Pending</button>
            <button type="button" class="btn-secondary btn-req-status-chip" data-rstatus="COMPLETED" style="padding:5px 10px; font-size:0.78rem; font-weight:700; ${this.reqStatusFilter === 'COMPLETED' ? 'border-color:var(--status-success); color:var(--status-success);' : ''}">✅ Fulfilled</button>
            <input type="text" id="inp-search-req" value="${String(this.reqSearchQuery || '').replace(/"/g, '&quot;')}" placeholder="🔍 Search request or item..." style="padding:7px 12px; border-radius:6px; font-size:0.82rem; border:1px solid var(--border-subtle); width:210px;" />
          </div>
        </div>
        <div class="table-responsive">
          <table class="data-table" style="width:100%;">
            <thead>
              <tr style="font-size:0.75rem; color:var(--text-muted);">
                <th>Request #</th>
                <th>Ingredient</th>
                <th>Requested Qty</th>
                <th>Raised</th>
                <th>Status</th>
                <th>Fulfillment</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.length > 0 ? filtered.map(r => {
                const st = String(r.status || 'PENDING_FULFILLMENT').toUpperCase();
                const isDone = st === 'COMPLETED';
                const trfNo = r.fulfillmentTransferId || r.fulfillment_transfer_id || '';
                return `
                  <tr>
                    <td><code>${r.requestNumber || r.request_number || r.id}</code></td>
                    <td><strong>${r.itemName || r.item_name || '—'}</strong><div style="font-size:0.74rem; color:var(--text-muted); font-family:monospace;">${r.itemCode || r.item_code || ''}</div></td>
                    <td style="font-weight:700;">${r.requestedQuantity || r.requested_quantity || 0} ${r.uom || ''}</td>
                    <td style="font-size:0.8rem; color:var(--text-muted);">${new Date(r.createdAt || r.created_at || Date.now()).toLocaleString()}</td>
                    <td><span class="badge ${isDone ? 'badge-success' : 'badge-warning'}" style="font-size:0.74rem;">${isDone ? '✅ COMPLETED' : `⏳ ${st}`}</span></td>
                    <td style="font-size:0.8rem; color:var(--text-muted);">${trfNo ? `<code>${trfNo}</code>` : 'Awaiting Inventory Manager'}</td>
                  </tr>
                `;
              }).join('') : `
                <tr>
                  <td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">📩 No matching Kitchen stock requests found.</td>
                </tr>
              `}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  renderLocationModalHTML(tenantId) {
    const item = this.locationModalItem;
    if (!item) return '';

    const balances = this._getCollection('stock_balances', tenantId);
    const locations = this._getCollection('storage_locations', tenantId);

    const itemBals = balances.filter(b => String(b.itemCode || b.item_code || b.itemId || b.id) === item.code && (!tenantId || b.tenantId === tenantId));

    return `
      <div style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; padding:20px;">
        <div class="card animate-fade-in" style="background:var(--bg-surface-1); width:100%; max-width:540px; padding:24px; border-radius:12px; border:1px solid var(--border-subtle); box-shadow:var(--shadow-lg);">
          <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle); padding-bottom:12px; margin-bottom:16px;">
            <div>
              <span class="badge ${item.isSemiFinished ? 'badge-warning' : 'badge-info'}" style="font-size:0.75rem;">${item.isSemiFinished ? '🥘 Semi-Finished' : '🥩 Raw Material'}</span>
              <h3 style="font-size:1.3rem; margin:4px 0 0; font-weight:700;">${item.name}</h3>
              <div style="font-size:0.75rem; color:var(--text-muted); font-family:monospace;">Item Code: ${item.code}</div>
            </div>
            <button id="btn-close-location-modal" style="background:none; border:none; color:var(--text-muted); font-size:1.4rem; cursor:pointer;">✕</button>
          </div>

          <div style="display:flex; flex-direction:column; gap:12px;">
            <div style="font-size:0.85rem; font-weight:700; color:var(--text-muted);">STOCK BALANCES BY LOCATION</div>
            ${itemBals.length > 0 ? itemBals.map(b => `
              <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; background:var(--bg-surface-2); border-radius:6px;">
                <div>
                  <div style="font-weight:700; font-size:0.9rem;">${b.locationName || b.locationCode || 'Main Kitchen Storage'}</div>
                  <div style="font-size:0.75rem; color:var(--text-muted);">Batch: ${b.batchNumber || 'N/A'}</div>
                </div>
                <div style="font-size:1.1rem; font-weight:800; color:var(--accent-primary);">${b.quantity} ${item.baseUom}</div>
              </div>
            `).join('') : `
              <div style="padding:14px; background:var(--bg-surface-2); border-radius:6px; font-size:0.85rem; color:var(--text-muted); text-align:center;">
                Main Kitchen Storage — On-Hand: <strong>${item.currentStock} ${item.baseUom}</strong>
              </div>
            `}
          </div>
        </div>
      </div>
    `;
  }

  renderRequestModalHTML(tenantId) {
    const enriched = this.getEnrichedInventory(tenantId);
    const item = this.requestModalItem;
    const kitchenLoc = [...this._resolveKitchenLocationCodes(tenantId)][0] || 'LOC-KITCHEN';
    const balances = this._getCollection('stock_balances', tenantId);
    const getMwhStock = (code) => balances
      .filter(b => String(b.itemCode || b.item_code) === String(code) && String(b.locationCode || b.location_code || '').toUpperCase() === 'LOC-MWH')
      .reduce((s, b) => s + (parseFloat(b.quantity ?? b.data?.quantity ?? 0) || 0), 0);
    const selectedCode = item ? item.code : (enriched[0]?.code || '');
    const mwhAvail = selectedCode ? getMwhStock(selectedCode) : 0;

    return `
      <div class="lock-screen-overlay animate-fade-in" style="z-index:1100;">
        <div class="card" style="max-width:500px; width:95%; padding:22px; background:var(--bg-surface-1); border:1px solid var(--border-subtle);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
            <h3 style="margin:0; font-size:1.15rem;">📩 Request Stock from Main Store</h3>
            <button type="button" id="btn-close-request-modal" class="btn-secondary" style="padding:4px 10px;">✕</button>
          </div>
          <div style="display:flex; flex-direction:column; gap:12px;">
            <div>
              <label style="display:block; font-size:0.75rem; font-weight:700; color:var(--text-muted); margin-bottom:4px;">KITCHEN INGREDIENT</label>
              ${item ? `
                <div style="padding:10px 12px; background:var(--bg-surface-2); border-radius:6px; border:1px solid var(--border-subtle);">
                  <strong>${item.name}</strong> <code style="color:var(--text-muted);">(${item.code})</code>
                  <div style="font-size:0.78rem; color:var(--text-muted); margin-top:4px;">
                    Kitchen On-Hand: <strong>${item.currentStock} ${item.baseUom}</strong> · Main Warehouse: <strong>${mwhAvail} ${item.baseUom}</strong>
                  </div>
                </div>
                <input type="hidden" id="inp-kit-req-code" value="${item.code}" />
              ` : `
                <select id="inp-kit-req-code" style="width:100%; padding:9px 10px; border-radius:6px;">
                  ${enriched.map(i => `<option value="${i.code}">${i.name} (${i.code}) — Kitchen: ${i.currentStock} ${i.baseUom}</option>`).join('')}
                </select>
              `}
            </div>
            <div style="display:grid; grid-template-columns:1fr 120px; gap:10px;">
              <div>
                <label style="display:block; font-size:0.75rem; font-weight:700; color:var(--text-muted); margin-bottom:4px;">REQUESTED QUANTITY *</label>
                <input type="number" id="inp-kit-req-qty" min="0.01" step="0.01" value="${item && item.reorderLevel > item.currentStock ? Number((item.reorderLevel - item.currentStock).toFixed(2)) : 5}" style="width:100%; padding:9px 10px;" />
              </div>
              <div>
                <label style="display:block; font-size:0.75rem; font-weight:700; color:var(--text-muted); margin-bottom:4px;">UOM</label>
                <input type="text" id="inp-kit-req-uom" value="${item ? item.baseUom : (enriched[0]?.baseUom || 'KG')}" readonly style="width:100%; padding:9px 10px; opacity:0.8;" />
              </div>
            </div>
            <div>
              <label style="display:block; font-size:0.75rem; font-weight:700; color:var(--text-muted); margin-bottom:4px;">NOTES (OPTIONAL)</label>
              <input type="text" id="inp-kit-req-notes" placeholder="e.g. Urgent for dinner prep (${kitchenLoc})" style="width:100%; padding:9px 10px;" />
            </div>
            <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:6px;">
              <button type="button" id="btn-cancel-kit-req" class="btn-secondary" style="padding:8px 16px;">Cancel</button>
              <button type="button" id="btn-submit-kit-req" class="btn-primary" style="padding:8px 18px; font-weight:700;">📩 Send to Inventory Manager</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  renderRequestAuditModalHTML(tenantId) {
    return '';
  }

  bindEvents(container, session, tenantId) {
    const subtabs = container.querySelectorAll('.btn-subtab');
    subtabs.forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.render(container, session);
      });
    });

    const searchInp = container.querySelector('#inp-search-inv');
    if (searchInp) {
      searchInp.addEventListener('input', (e) => {
        this.searchQuery = e.target.value;
        this.render(container, session);
        const restored = container.querySelector('#inp-search-inv');
        if (restored) {
          restored.focus();
          restored.setSelectionRange(restored.value.length, restored.value.length);
        }
      });
    }

    container.querySelectorAll('.btn-status-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        this.statusFilter = btn.dataset.status || 'ALL';
        this.render(container, session);
      });
    });

    const catSel = container.querySelector('#sel-cat-filter');
    if (catSel) {
      catSel.addEventListener('change', (e) => {
        this.categoryFilter = e.target.value || 'ALL';
        this.render(container, session);
      });
    }

    const reqSearchInp = container.querySelector('#inp-search-req');
    if (reqSearchInp) {
      reqSearchInp.addEventListener('input', (e) => {
        this.reqSearchQuery = e.target.value;
        this.render(container, session);
        const restored = container.querySelector('#inp-search-req');
        if (restored) {
          restored.focus();
          restored.setSelectionRange(restored.value.length, restored.value.length);
        }
      });
    }

    container.querySelectorAll('.btn-req-status-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        this.reqStatusFilter = btn.dataset.rstatus || 'ALL';
        this.render(container, session);
      });
    });

    const whereBtns = container.querySelectorAll('.btn-where-is-it');
    whereBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const enriched = this.getEnrichedInventory(tenantId);
        this.locationModalItem = enriched.find(i => i.code === btn.dataset.code) || null;
        this.render(container, session);
      });
    });

    const closeLocBtn = container.querySelector('#btn-close-location-modal');
    if (closeLocBtn) {
      closeLocBtn.addEventListener('click', () => {
        this.locationModalItem = null;
        this.render(container, session);
      });
    }

    container.querySelectorAll('.btn-open-request-modal').forEach(btn => {
      btn.addEventListener('click', () => {
        const code = btn.dataset.code;
        const enriched = this.getEnrichedInventory(tenantId);
        this.requestModalItem = code ? (enriched.find(i => i.code === code) || null) : null;
        if (!code && enriched.length === 0) {
          alert('No active kitchen inventory items available to request.');
          return;
        }
        this._openRequestModal = true;
        this.render(container, session);
      });
    });

    const closeReqModal = () => {
      this._openRequestModal = false;
      this.requestModalItem = null;
      this.render(container, session);
    };
    container.querySelector('#btn-close-request-modal')?.addEventListener('click', closeReqModal);
    container.querySelector('#btn-cancel-kit-req')?.addEventListener('click', closeReqModal);

    const reqSelect = container.querySelector('select#inp-kit-req-code');
    if (reqSelect) {
      reqSelect.addEventListener('change', () => {
        const enriched = this.getEnrichedInventory(tenantId);
        const picked = enriched.find(i => i.code === reqSelect.value);
        const uomInp = container.querySelector('#inp-kit-req-uom');
        if (picked && uomInp) uomInp.value = picked.baseUom;
      });
    }

    const submitReqBtn = container.querySelector('#btn-submit-kit-req');
    if (submitReqBtn) {
      submitReqBtn.addEventListener('click', async () => {
        const code = container.querySelector('#inp-kit-req-code')?.value;
        const qty = parseFloat(container.querySelector('#inp-kit-req-qty')?.value || '0') || 0;
        const notes = String(container.querySelector('#inp-kit-req-notes')?.value || '').trim();
        const enriched = this.getEnrichedInventory(tenantId);
        const picked = enriched.find(i => i.code === code);
        if (!picked || qty <= 0) {
          alert('Please select an ingredient and enter a quantity > 0.');
          return;
        }
        const kitchenLoc = [...this._resolveKitchenLocationCodes(tenantId)][0] || 'LOC-KITCHEN';
        const gw = this.dataGateway || (typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null);
        if (!gw || typeof gw.create !== 'function') {
          alert('Data gateway unavailable; cannot submit request.');
          return;
        }
        submitReqBtn.disabled = true;
        submitReqBtn.textContent = 'Sending...';
        try {
          const reqNo = `REQ-KIT-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}`;
          await gw.create('inventory_requests', {
            id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            tenantId: tenantId || 'tenant_h0qc7wf',
            requestNumber: reqNo,
            department: 'Kitchen',
            fromLocationCode: 'LOC-MWH',
            toLocationCode: kitchenLoc,
            itemCode: picked.code,
            itemName: picked.name,
            requestedQuantity: qty,
            uom: picked.baseUom,
            onHandAtRequest: picked.currentStock,
            requestedBy: session?.employeeName || session?.userName || 'Chef',
            notes,
            status: 'PENDING_FULFILLMENT',
            createdAt: new Date().toISOString()
          });
          this._openRequestModal = false;
          this.requestModalItem = null;
          this.activeTab = 'REQUESTS';
          alert(`📩 Request ${reqNo} sent to Inventory Manager for ${qty} ${picked.baseUom} of ${picked.name}.`);
          this.render(container, session);
        } catch (err) {
          alert('Failed to submit stock request: ' + (err?.message || err));
          submitReqBtn.disabled = false;
          submitReqBtn.textContent = '📩 Send to Inventory Manager';
        }
      });
    }
  }
}
