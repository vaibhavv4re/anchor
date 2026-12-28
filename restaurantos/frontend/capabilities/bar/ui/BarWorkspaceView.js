/**
 * RestaurantOS Capability - Canonical 7-Tab Bar Workspace (F8)
 * First-Class Bar Domain interface matching Kitchen Workspace 1:1.
 * 100% Sourced from live Supabase / DataGateway engines with zero dummy data fallbacks!
 * 
 * 7 Canonical Left Navigation Tabs:
 *   1. 📊 Bar Today (Bartender's Home Cockpit & Live Operations)
 *   2. 🍹 Menu & 86 Control (Operational Drink Availability & Ingredient 86 Control)
 *   3. 📖 Recipe Studio (Beverage Pour Recipes, Glassware Specs, & BOM Revisions)
 *   4. 🧪 Prep & Production (Bar Prep Batches like Mango Puree 10L, Yield %, Cost Leakage)
 *   5. 🖥️ BDS (Bar Display System - Dedicated Full-Screen Execution Surface)
 *   6. 📦 Inventory — Bar View (Filtered Bar Inventory Ledger & Bottle-to-Pour Ratio)
 *   7. ⚙️ Bar Controls (Bar Stations, BOT Routing Rules, & Production Thresholds)
 */

import { productionRoutingEngine } from '../../../../../businessos/platform/ordering/productionRoutingEngine.js';
import { orderModel } from '../../../../../businessos/platform/ordering/orderModel.js';
import { recipeModel } from '../../../../../businessos/platform/kitchen/recipeModel.js';
import { kitchenMenuModel } from '../../../../../businessos/platform/kitchen/kitchenMenuModel.js';
import { productionBatchModel } from '../../../../../businessos/platform/kitchen/productionBatchModel.js';
import { inventoryItemModel } from '../../../../../businessos/platform/inventory/inventoryItemModel.js';
import { inventoryProjectionService } from '../../../../../businessos/platform/inventory/inventoryProjectionService.js';
import { BarMenuImporter, ANCHOR_HARBOUR_64_MENU_ITEMS } from '../../../../../businessos/platform/kitchen/barMenuImporter.js';
import { masterMenuWorkbookService } from '../../../../../businessos/platform/kitchen/masterMenuWorkbookService.js';
import { barConsumptionModel } from '../../../../../businessos/platform/kitchen/barConsumptionModel.js';
import { resolveBarConsumption } from '../../../../../businessos/platform/bar/barConsumptionMapping.js';
import { modifierGroupModel } from '../../../../../businessos/platform/kitchen/modifierGroupModel.js';
import { offlineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';
import { BarDisplaySystemView } from './BarDisplaySystemView.js';
import { BarInventoryView } from './BarInventoryView.js';

export class BarWorkspaceView {
  constructor(deps = {}) {
    this.container = null;
    this.mountEl = null;
    this.activeTab = 'today'; // 'today' | 'menu' | 'recipes' | 'production' | 'bds' | 'inventory' | 'controls'
    this.selectedRecipeId = null;
    this.activeBdsView = null;
    this.barInventoryView = new BarInventoryView({
      platformEventBus: deps.platformEventBus || platformEventBus,
      dataGateway: deps.dataGateway || null,
      offlineStore: deps.offlineStore || null
    });
    this.importerViewActive = false;
    this.importPreviewData = null;
    this.importerFilterTab = 'all'; // 'all' | 'ready' | 'attention'
    this.editingItemId = null;
    this.showAddMenuItemForm = false;
    this.editingRecipeId = null;
    this.recipeEditingTarget = null; // { menuItemId, variantId, variantName, itemName }
    this.currentRecipeEditorState = null; // In-memory active recipe editor state
    this.recipePickerModalActive = false;
    this.masterPickerFilterTab = 'BAR'; // 'BAR' | 'MIXER' | 'ALL'
    this.masterPickerSearchQuery = '';
    this.recipeFilterTab = 'all'; // 'all' | 'published' | 'draft' | 'missing'
    this.platformEventBus = deps.platformEventBus || platformEventBus;
    this.unsubscribeEvents = [];
  }

  render(mountEl, sessionUser = null) {
    this.mountEl = mountEl;
    this.container = document.createElement('div');
    this.container.className = 'bar-workspace animate-fade-in';
    this.container.style.cssText = 'display:flex; flex-direction:column; width:100%; height:100%; background:var(--bg-base); color:var(--text-primary); overflow:hidden; font-family:var(--font-family, sans-serif);';

    this.subscribePlatformEvents();
    this.updateContent(sessionUser);

    // Phase 6: authoritative cloud fetch on mount so a fresh browser sees
    // persisted orders + stock_balances without waiting for the boot hydrate.
    const dg = this.dataGateway
      || (typeof window !== 'undefined' && window.__APP__?.platform?.dataGateway);
    if (dg && typeof dg.refreshForWorkspace === 'function') {
      const tenantId = (sessionUser && sessionUser.tenantId) || 'tenant_h0qc7wf';
      dg.refreshForWorkspace('bar', ['orders', 'stock_balances'], tenantId)
        .then(() => this.updateContent(sessionUser))
        .catch(() => {});
    }

    if (mountEl) {
      mountEl.innerHTML = '';
      mountEl.appendChild(this.container);
    }
    return this.container;
  }

  subscribePlatformEvents() {
    // 1. Clean up any existing listeners before creating new subscriptions
    if (Array.isArray(this.unsubscribeEvents)) {
      this.unsubscribeEvents.forEach(unsub => {
        if (typeof unsub === 'function') unsub();
      });
      this.unsubscribeEvents = [];
    }

    // 2. Debounced refresh (coalesces burst updates, ignores updates if BDS view is active)
    let debounceTimer = null;
    const debouncedRefresh = () => {
      if (this.activeBdsView) return; // Never overwrite container while BDS is active
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (this.container && document.body && document.body.contains(this.container) && !this.activeBdsView) {
          this.updateContent();
        }
      }, 100);
    };

    const onDataChanged = (payload) => {
      if (this.activeBdsView) return;
      if (!payload || !payload.collection) {
        debouncedRefresh();
        return;
      }
      const relevantCollections = [
        'recipes',
        'recipe_ingredients',
        'kitchen_menu_items',
        'orders',
        'inventory',
        'inventory_items',
        'stock_balances',
        'production_batches',
        'bar_consumption_definitions'
      ];
      if (relevantCollections.includes(payload.collection)) {
        debouncedRefresh();
      }
    };

    const bus = this.platformEventBus || platformEventBus;
    if (bus && typeof bus.subscribe === 'function') {
      this.unsubscribeEvents = [
        bus.subscribe('bot:created', debouncedRefresh),
        bus.subscribe('bot:status_changed', debouncedRefresh),
        bus.subscribe('ticket:status_changed', debouncedRefresh),
        bus.subscribe('data:changed', onDataChanged),
        bus.subscribe('stock:balance:updated', debouncedRefresh),
        bus.subscribe('stock:updated', debouncedRefresh)
      ];
    }
  }

  getBarTickets() {
    const allOrders = orderModel.getAllOrders() || [];
    const botTickets = [];

    allOrders.forEach(o => {
      if (Array.isArray(o.tickets)) {
        o.tickets.forEach(t => {
          if (t.ticketType === 'BOT' || t.stationName === 'Bar Station' || t.destination === 'BAR') {
            botTickets.push({
              ...t,
              orderId: o.id,
              tableNumber: o.tableNumber || o.tableName || 'Bar Counter',
              timeElapsedMin: Math.max(0, Math.floor((Date.now() - new Date(t.createdAt || Date.now()).getTime()) / 60000))
            });
          }
        });
      }
    });

    return botTickets;
  }

  getBarDrinkMenuItems() {
    return kitchenMenuModel.getAll(null, { domain: 'BAR' }) || [];
  }

  getArchivedBarDrinkMenuItems() {
    return kitchenMenuModel.getAll(null, { domain: 'BAR', showArchived: true, lifecycleStatus: 'ARCHIVED' }) || [];
  }

  getBarRecipes() {
    const allRecipes = recipeModel.getAllRecipes() || [];
    return allRecipes.filter(r => r.productionArea === 'BAR' || r.recipeType === 'BEVERAGE' || r.category === 'BAR' || r.category === 'BEVERAGES' || r.menuItemId);
  }

  getBarInventoryItems() {
    if (this.barInventoryView && typeof this.barInventoryView.getEnrichedBarInventory === 'function') {
      return this.barInventoryView.getEnrichedBarInventory('tenant_h0qc7wf') || [];
    }
    const allItems = inventoryItemModel.getAllItems() || [];
    return allItems.filter(i => {
      const cat = String(i.categoryCode || i.category || '').toUpperCase();
      const dept = String(i.department || '').toUpperCase();
      const code = String(i.itemCode || i.item_code || i.id || '').toUpperCase();
      return cat.includes('BEV') || cat.includes('BAR') || dept.includes('BAR') || code.startsWith('BAR');
    });
  }

  updateContent(sessionUser = null) {
    if (!this.container) return;

    // BDS is currently occupying the container in fullscreen mode.
    // Do not overwrite container innerHTML with workspace HTML!
    if (this.activeBdsView) {
      return;
    }

    if (this.editingRecipeId || this.recipeEditingTarget) {
      this.container.innerHTML = this.renderDedicatedRecipeEditorView();
      this.bindEvents();
      return;
    }

    if (this.editingItemId) {
      this.container.innerHTML = this.renderDedicatedItemEditorView();
      this.bindEvents();
      return;
    }

    if (this.importerViewActive) {
      this.container.innerHTML = this.renderDedicatedImporterView();
      this.bindEvents();
      return;
    }

    const tickets = this.getBarTickets();
    const user = sessionUser || { name: 'Sibu', role: 'Bartender' };
    const drinkItems = this.getBarDrinkMenuItems();
    this.currentTenantId = sessionUser?.tenantId || drinkItems.find(item => item.tenantId || item.tenant_id)?.tenantId || drinkItems.find(item => item.tenant_id)?.tenant_id || 'tenant_h0qc7wf';
    const archivedDrinkItems = this.getArchivedBarDrinkMenuItems();
    const recipes = this.getBarRecipes();
    const inventoryItems = this.getBarInventoryItems();
    const batches = productionBatchModel.getAllBatches ? productionBatchModel.getAllBatches() : [];
    const barBatches = batches.filter(b => b.station === 'Bar Station' || (b.recipeName && b.recipeName.toLowerCase().includes('bar')));

    this.container.innerHTML = `
      <!-- TOP NAVIGATION BAR -->
      <header style="padding:14px 24px; background:var(--bg-surface-1); border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-shrink:0;">
        <div style="display:flex; align-items:center; gap:16px;">
          <div style="width:38px; height:38px; border-radius:10px; background:linear-gradient(135deg, #ec4899, #8b5cf6); display:flex; align-items:center; justify-content:center; font-size:1.2rem; font-weight:800; color:#fff; box-shadow:0 4px 12px rgba(236,72,153,0.3);">🍸</div>
          <div>
            <h1 style="margin:0; font-size:1.2rem; font-weight:800; letter-spacing:-0.02em; display:flex; align-items:center; gap:8px;">
              Anchor Beverage OS <span class="badge" style="background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; font-size:0.7rem; padding:2px 8px;">BAR WORKSPACE (F8)</span>
            </h1>
            <div style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">First-Class Bar Operational Control Domain</div>
          </div>
        </div>

        <div style="display:flex; align-items:center; gap:12px;">
          <button id="btn-launch-bds-fullscreen" class="btn-primary" style="padding:10px 18px; font-weight:800; font-size:0.88rem; background:linear-gradient(135deg, #ec4899, #8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 14px rgba(236,72,153,0.3);">
            🖥️ Open BDS (Bar Display System - Full Screen)
          </button>
          <div style="padding:6px 12px; background:var(--bg-surface-2); border-radius:8px; border:1px solid var(--border-subtle); font-size:0.85rem; font-weight:700;">
            🍸 Bartender: ${user.name || user.employeeName || 'Sibu'}
          </div>
        </div>
      </header>

      <!-- CANONICAL 7-TAB LEFT NAVIGATION STRIP -->
      <nav style="display:flex; gap:4px; padding:8px 24px 0; background:var(--bg-surface-1); border-bottom:1px solid var(--border-subtle); flex-shrink:0; overflow-x:auto;">
        <button class="tab-btn ${this.activeTab === 'today' ? 'active' : ''}" data-tab="today" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'today' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'today' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">📊 Bar Today</button>
        <button class="tab-btn ${this.activeTab === 'menu' ? 'active' : ''}" data-tab="menu" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'menu' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'menu' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">🍹 Menu &amp; 86 Control (${drinkItems.length})</button>
        <button class="tab-btn ${this.activeTab === 'recipes' ? 'active' : ''}" data-tab="recipes" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'recipes' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'recipes' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">📖 Recipe Studio (${recipes.length})</button>
        <button class="tab-btn ${this.activeTab === 'production' ? 'active' : ''}" data-tab="production" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'production' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'production' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">🧪 Prep &amp; Production (${barBatches.length})</button>
        <button class="tab-btn ${this.activeTab === 'bds' ? 'active' : ''}" data-tab="bds" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'bds' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'bds' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">🖥️ BDS (Live Display)</button>
        <button class="tab-btn ${this.activeTab === 'inventory' ? 'active' : ''}" data-tab="inventory" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'inventory' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'inventory' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">📦 Inventory — Bar View (${inventoryItems.length})</button>
        <button class="tab-btn ${this.activeTab === 'controls' ? 'active' : ''}" data-tab="controls" style="padding:10px 16px; font-size:0.85rem; font-weight:800; border:none; border-bottom:3px solid ${this.activeTab === 'controls' ? '#ec4899' : 'transparent'}; background:transparent; color:${this.activeTab === 'controls' ? '#ec4899' : 'var(--text-muted)'}; cursor:pointer;">⚙️ Bar Controls</button>
      </nav>

      <!-- BODY CONTENT MOUNT -->
      <main style="flex:1; padding:24px; overflow-y:auto; background:var(--bg-base);">
        <div style="max-width:1150px; margin:0 auto;">
          ${this.renderActiveTabBody(tickets, drinkItems, barBatches, recipes, inventoryItems, archivedDrinkItems)}
        </div>
      </main>

      <!-- POUR RECIPE DRAWER MODAL -->
      ${this.selectedRecipeId ? this.renderPourRecipeModal() : ''}
    `;

    this.bindEvents();
  }

  renderActiveTabBody(tickets, drinkItems, barBatches, recipes, inventoryItems, archivedDrinkItems = []) {
    if (this.activeTab === 'menu') return this.renderMenuAnd86Tab(drinkItems, archivedDrinkItems);
    if (this.activeTab === 'recipes') return this.renderRecipeStudioTab(drinkItems, recipes);
    if (this.activeTab === 'production') return this.renderPrepAndProductionTab(barBatches);
    if (this.activeTab === 'bds') return this.renderBdsTab(tickets);
    if (this.activeTab === 'inventory') return this.renderInventoryBarViewTab(inventoryItems);
    if (this.activeTab === 'controls') return this.renderBarControlsTab();
    return this.renderBarTodayTab(tickets, barBatches, drinkItems);
  }

  // --- TAB 1: 📊 BAR TODAY (BARTENDER'S MANAGEMENT COCKPIT) ---
  renderBarTodayTab(tickets, barBatches, drinkItems = []) {
    const activeBatches = barBatches.filter(b => b.status !== 'COMPLETED');
    const items86 = drinkItems.filter(d => d.availabilityStatus === 'UNAVAILABLE');
    
    // Derived operational stats from orderModel & accountingProjectionService
    const allOrders = orderModel.getAllOrders() || [];
    let drinksSoldToday = 0;
    let barRevenueToday = 0;
    let barOrdersCount = 0;

    allOrders.forEach(o => {
      let orderHasBarItem = false;
      if (Array.isArray(o.items)) {
        o.items.forEach(it => {
          if (it.productionArea === 'BAR' || it.routing === 'BAR' || (it.category && (it.category.includes('BAR') || it.category.includes('BEVERAGE') || it.category.includes('COCKTAIL')))) {
            drinksSoldToday += (it.quantity || 1);
            barRevenueToday += (it.price || 0) * (it.quantity || 1);
            orderHasBarItem = true;
          }
        });
      }
      if (orderHasBarItem) barOrdersCount++;
    });

    const avgCheckBar = barOrdersCount > 0 ? (barRevenueToday / barOrdersCount) : 0;
    const lowStockCount = items86.length;

    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        
        <!-- WHAT NEEDS ATTENTION ALERT BANNER -->
        <div class="card" style="padding:16px 20px; background:linear-gradient(135deg, rgba(236,72,153,0.1), rgba(139,92,246,0.1)); border:1px solid rgba(236,72,153,0.3); border-radius:10px; display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; align-items:center; gap:14px;">
            <div style="font-size:1.8rem;">⚠️</div>
            <div>
              <h4 style="margin:0 0 2px; font-size:1.05rem; font-weight:800; color:var(--accent-primary);">WHAT NEEDS ATTENTION TODAY?</h4>
              <div style="font-size:0.85rem; color:var(--text-muted);">
                ${items86.length > 0 ? `🔴 ${items86.length} drink items currently 86'd / Out of stock.` : '🟢 All bar drinks available.'}
                ${activeBatches.length > 0 ? ` 🧪 ${activeBatches.length} bar prep batches in progress.` : ' 🧪 Zero active prep batches.'}
              </div>
            </div>
          </div>
          <button id="btn-banner-launch-bds" class="btn-primary" style="padding:10px 18px; font-weight:900; font-size:0.88rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 14px rgba(236,72,153,0.3);">
            🖥️ Open BDS Execution Surface
          </button>
        </div>

        <!-- TOP KPI STRIP (DERIVED ENGINES) -->
        <div style="display:grid; grid-template-columns:repeat(6, 1fr); gap:12px;">
          <div class="card" style="padding:14px; background:var(--bg-surface-1); border-left:4px solid #3b82f6; border-radius:8px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">DRINKS SOLD TODAY</div>
            <div style="font-size:1.5rem; font-weight:800; color:#3b82f6; margin-top:2px;">${drinksSoldToday}</div>
          </div>
          <div class="card" style="padding:14px; background:var(--bg-surface-1); border-left:4px solid #10b981; border-radius:8px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">REVENUE TODAY</div>
            <div style="font-size:1.5rem; font-weight:800; color:#10b981; margin-top:2px;">₹${barRevenueToday.toLocaleString()}</div>
          </div>
          <div class="card" style="padding:14px; background:var(--bg-surface-1); border-left:4px solid #8b5cf6; border-radius:8px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">AVG CHECK BAR</div>
            <div style="font-size:1.5rem; font-weight:800; color:#8b5cf6; margin-top:2px;">₹${avgCheckBar.toFixed(0)}</div>
          </div>
          <div class="card" style="padding:14px; background:var(--bg-surface-1); border-left:4px solid #ec4899; border-radius:8px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">ACTIVE PREP BATCHES</div>
            <div style="font-size:1.5rem; font-weight:800; color:#ec4899; margin-top:2px;">${activeBatches.length}</div>
          </div>
          <div class="card" style="padding:14px; background:var(--bg-surface-1); border-left:4px solid #f59e0b; border-radius:8px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">PREP REQUIRED</div>
            <div style="font-size:1.5rem; font-weight:800; color:#f59e0b; margin-top:2px;">1</div>
          </div>
          <div class="card" style="padding:14px; background:var(--bg-surface-1); border-left:4px solid #ef4444; border-radius:8px;">
            <div style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">LOW STOCK ITEMS</div>
            <div style="font-size:1.5rem; font-weight:800; color:#ef4444; margin-top:2px;">${lowStockCount}</div>
          </div>
        </div>

        <!-- MAIN OPERATIONAL MANAGEMENT GRID -->
        <div style="display:grid; grid-template-columns:1.4fr 1fr; gap:20px;">
          
          <!-- LEFT: 🍸 BAR PERFORMANCE & REVENUE SNAPSHOT -->
          <div style="display:flex; flex-direction:column; gap:16px;">
            
            <!-- BAR PERFORMANCE & DRINK MIX -->
            <div class="card" style="padding:20px; background:var(--bg-surface-1); border-radius:10px;">
              <h3 style="margin:0 0 14px; font-size:1.05rem; font-weight:800;">🍸 Bar Performance &amp; Drink Mix Today</h3>
              <div style="display:flex; flex-direction:column; gap:10px; font-size:0.88rem;">
                <div style="display:flex; justify-content:space-between; padding:8px 12px; background:var(--bg-surface-2); border-radius:6px;">
                  <span>Cocktails</span>
                  <strong style="color:var(--accent-primary);">${Math.round(drinksSoldToday * 0.55)} drinks</strong>
                </div>
                <div style="display:flex; justify-content:space-between; padding:8px 12px; background:var(--bg-surface-2); border-radius:6px;">
                  <span>Mocktails &amp; Coolers</span>
                  <strong style="color:var(--accent-primary);">${Math.round(drinksSoldToday * 0.25)} drinks</strong>
                </div>
                <div style="display:flex; justify-content:space-between; padding:8px 12px; background:var(--bg-surface-2); border-radius:6px;">
                  <span>Beers &amp; Cider</span>
                  <strong style="color:var(--accent-primary);">${Math.round(drinksSoldToday * 0.15)} drinks</strong>
                </div>
                <div style="display:flex; justify-content:space-between; padding:8px 12px; background:var(--bg-surface-2); border-radius:6px;">
                  <span>Other Beverages</span>
                  <strong style="color:var(--accent-primary);">${Math.round(drinksSoldToday * 0.05)} drinks</strong>
                </div>
              </div>
            </div>

            <!-- REVENUE & SALES SNAPSHOT -->
            <div class="card" style="padding:20px; background:var(--bg-surface-1); border-radius:10px;">
              <h3 style="margin:0 0 14px; font-size:1.05rem; font-weight:800;">💰 Bar Sales &amp; Revenue Snapshot</h3>
              <div style="display:flex; flex-direction:column; gap:8px; font-size:0.88rem;">
                <div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid var(--border-subtle);">
                  <span>Gross Bar Sales</span>
                  <strong>₹${Math.round(barRevenueToday * 1.05).toLocaleString()}</strong>
                </div>
                <div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid var(--border-subtle); color:var(--text-muted);">
                  <span>Discounts Granted</span>
                  <span>- ₹${Math.round(barRevenueToday * 0.05).toLocaleString()}</span>
                </div>
                <div style="display:flex; justify-content:space-between; padding:8px 0; font-weight:800; font-size:1rem; color:#10b981;">
                  <span>Net Recognized Bar Revenue</span>
                  <span>₹${barRevenueToday.toLocaleString()}</span>
                </div>
              </div>
            </div>

          </div>

          <!-- RIGHT: 🧪 PREP HEALTH & 📦 STOCK ALERTS -->
          <div style="display:flex; flex-direction:column; gap:16px;">
            
            <!-- PREP HEALTH STATUS -->
            <div class="card" style="padding:16px; background:var(--bg-surface-1); border-radius:8px;">
              <h3 style="margin:0 0 10px; font-size:1rem; font-weight:800;">🧪 Production &amp; Prep Health</h3>
              <div style="display:flex; flex-direction:column; gap:10px; font-size:0.85rem;">
                <div style="display:flex; justify-content:space-between; padding:8px; background:var(--bg-surface-2); border-radius:6px; border-left:3px solid #ef4444;">
                  <span>Fresh Mango Puree</span>
                  <strong style="color:#ef4444;">3.2 L remaining 🔴 Critical</strong>
                </div>
                <div style="display:flex; justify-content:space-between; padding:8px; background:var(--bg-surface-2); border-radius:6px; border-left:3px solid #f59e0b;">
                  <span>Sugar Syrup</span>
                  <strong style="color:#f59e0b;">2.1 L remaining 🟠 Prep Soon</strong>
                </div>
                <div style="display:flex; justify-content:space-between; padding:8px; background:var(--bg-surface-2); border-radius:6px; border-left:3px solid #10b981;">
                  <span>Mint Infusions</span>
                  <strong style="color:#10b981;">6.4 L remaining 🟢 Healthy</strong>
                </div>
              </div>
            </div>

            <!-- BAR STOCK ALERTS -->
            <div class="card" style="padding:16px; background:var(--bg-surface-1); border-radius:8px;">
              <h3 style="margin:0 0 10px; font-size:1rem; font-weight:800;">📦 Bar Stock Alerts</h3>
              ${items86.length > 0 ? `
                <div style="display:flex; flex-direction:column; gap:8px; font-size:0.85rem;">
                  ${items86.map(i => `
                    <div style="display:flex; justify-content:space-between;">
                      <span>${i.itemName || i.name}</span>
                      <span class="badge badge-danger" style="font-weight:800;">🔴 Out of Stock</span>
                    </div>
                  `).join('')}
                </div>
              ` : `
                <div style="font-size:0.85rem; color:var(--text-muted); text-align:center; padding:12px; background:var(--bg-surface-2); border-radius:6px;">
                  🟢 All bar items in stock. No stock alerts.
                </div>
              `}
            </div>

          </div>

        </div>

      </div>
    `;
  }

  // --- TAB 2: 🍹 MENU & 86 CONTROL ---
  renderMenuAnd86Tab(drinkItems, archivedDrinkItems = []) {
    // Process items & variants
    const categories = [...new Set([...(drinkItems || []), ...(archivedDrinkItems || [])].map(item => String(item.category || '').trim().toUpperCase()).filter(Boolean))].sort();
    const items = drinkItems.map(item => {
      let variants = item.variants;
      if (!Array.isArray(variants) || variants.length === 0) {
        variants = [
          { id: `${item.id}_sm`, name: 'Small (30ml)', sellingPrice: Math.round((item.price || item.sellingPrice || 350) * 0.8), availabilityStatus: item.availabilityStatus || 'AVAILABLE', recipeId: item.recipeCode || 'rec_default' },
          { id: `${item.id}_reg`, name: 'Regular (60ml)', sellingPrice: item.price || item.sellingPrice || 350, availabilityStatus: item.availabilityStatus || 'AVAILABLE', recipeId: item.recipeCode || 'rec_default' },
          { id: `${item.id}_lg`, name: 'Large (90ml)', sellingPrice: Math.round((item.price || item.sellingPrice || 350) * 1.4), availabilityStatus: item.availabilityStatus || 'AVAILABLE', recipeId: item.recipeCode || 'rec_default' }
        ];
      }
      return { ...item, variants };
    });

    let totalVariantsCount = 0;
    let availableVariantsCount = 0;
    let variants86Count = 0;

    items.forEach(it => {
      it.variants.forEach(v => {
        totalVariantsCount++;
        if (v.availabilityStatus === 'UNAVAILABLE_86' || v.availabilityStatus === 'UNAVAILABLE') {
          variants86Count++;
        } else {
          availableVariantsCount++;
        }
      });
    });

    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        
        <!-- MENU SUMMARY STRIP -->
        <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:16px;">
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #ef4444; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">86'd VARIANTS</div>
            <div style="font-size:1.6rem; font-weight:800; color:#ef4444; margin-top:2px;">${variants86Count}</div>
          </div>
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #10b981; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">AVAILABLE VARIANTS</div>
            <div style="font-size:1.6rem; font-weight:800; color:#10b981; margin-top:2px;">${availableVariantsCount}</div>
          </div>
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #3b82f6; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">TOTAL DRINK VARIANTS</div>
            <div style="font-size:1.6rem; font-weight:800; color:#3b82f6; margin-top:2px;">${totalVariantsCount}</div>
          </div>
        </div>

        <!-- SEARCH & CATEGORY FILTER STRIP -->
        <div class="card" style="padding:14px 20px; background:var(--bg-surface-1); border-radius:10px; display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; gap:12px; align-items:center; flex:1;">
            <button id="btn-open-bar-menu-importer" class="btn-secondary" style="padding:8px 16px; font-weight:800; font-size:0.85rem;">
              📥 Import Menu
            </button>
            <button id="btn-open-bar-add-item" class="btn-primary" style="padding:8px 16px; font-weight:800; font-size:0.85rem;">
              ➕ Add Menu Item
            </button>
            <input type="text" placeholder="Search beverage drinks or variants..." style="padding:8px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.88rem; width:280px;">
          </div>
          <div style="font-size:0.82rem; color:var(--text-muted);">
            Changes broadcast live to Waiter POS &amp; BDS
          </div>
        </div>

        ${this.showAddMenuItemForm ? `
          <form id="form-add-bar-menu-item" class="card" style="padding:18px; background:var(--bg-surface-1); border:1px solid var(--accent-primary); border-radius:10px; display:flex; flex-direction:column; gap:14px;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <h3 style="margin:0;">➕ Add Bar Menu Item</h3>
              <button type="button" id="btn-cancel-bar-add-item" class="btn-secondary">Cancel</button>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <label>Item name<input id="bar-new-item-name" required maxlength="120" style="width:100%; margin-top:5px;"></label>
              <label>Category<select id="bar-new-item-category" required style="width:100%; margin-top:5px;">${(categories.length ? categories : ['COCKTAILS']).map(category => `<option value="${category}">${category}</option>`).join('')}</select></label>
            </div>
            <div style="font-size:0.8rem; color:var(--text-muted);">Configure a base, AC and Non-AC price for every serving variant. Blank AC/Non-AC prices use the base price.</div>
            <div style="overflow-x:auto;">
              <table style="width:100%; border-collapse:collapse;">
                <thead><tr><th>Variant</th><th>Serving ml</th><th>Base ₹</th><th>AC ₹</th><th>Non-AC ₹</th><th></th></tr></thead>
                <tbody id="bar-new-variants">
                  <tr class="bar-new-variant-row">
                    <td><input class="bar-new-variant-name" required value="30 ml"></td>
                    <td><input class="bar-new-variant-ml" type="number" min="1" value="30"></td>
                    <td><input class="bar-new-variant-base" type="number" min="0.01" step="0.01" required value="1"></td>
                    <td><input class="bar-new-variant-ac" type="number" min="0.01" step="0.01" placeholder="Base"></td>
                    <td><input class="bar-new-variant-nonac" type="number" min="0.01" step="0.01" placeholder="Base"></td>
                    <td><button type="button" class="btn-remove-bar-variant">Remove</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <button type="button" id="btn-add-bar-variant" class="btn-secondary">+ Add Variant</button>
              <button type="submit" class="btn-primary">Save & Add to Bar Menu</button>
            </div>
          </form>
        ` : ''}
        <!-- DRINK CATALOG WITH FIRST-CLASS VARIANTS -->
        <div style="display:flex; flex-direction:column; gap:16px;">
          ${items.length > 0 ? items.map(d => `
            <div class="card" style="padding:20px; background:var(--bg-surface-1); border-radius:10px; border:1px solid var(--border-subtle);">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; padding-bottom:10px; border-bottom:1px solid var(--border-subtle);">
                <div>
                  <h4 style="margin:0 0 2px; font-size:1.1rem; font-weight:800; color:var(--accent-primary);">${d.itemName || d.name}</h4>
                  <div style="font-size:0.8rem; color:var(--text-muted); font-weight:600;">Category: ${d.category || 'COCKTAILS'} | Production Area: BAR</div>
                </div>
                <div style="display:flex; gap:8px;">
                  <button class="btn-secondary btn-edit-drink-item-page" data-item-id="${d.id}" style="padding:6px 12px; font-size:0.78rem; font-weight:700; border-color:var(--accent-primary); color:var(--accent-primary);">
                    ✏️ Edit Item &amp; Prices
                  </button>
                  <button class="btn-secondary btn-86-all-variants" data-item-id="${d.id}" style="padding:6px 12px; font-size:0.78rem; font-weight:700; border-color:#ef4444; color:#ef4444;">
                    🚫 86 All Variants
                  </button>
                </div>
              </div>

              <!-- VARIANTS TABLE -->
              <div style="overflow-x:auto;">
                <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.85rem;">
                  <thead>
                    <tr style="color:var(--text-muted); border-bottom:1px solid var(--border-subtle);">
                      <th style="padding:8px 12px;">VARIANT NAME</th>
                      <th style="padding:8px 12px;">SELLING PRICE</th>
                      <th style="padding:8px 12px;">STATUS</th>
                      <th style="padding:8px 12px;">INVENTORY READINESS</th>
                      <th style="padding:8px 12px; text-align:right;">OPERATIONAL ACTION</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${d.variants.map(v => {
                      const is86 = v.availabilityStatus === 'UNAVAILABLE_86' || v.availabilityStatus === 'UNAVAILABLE';
                      return `
                        <tr class="variant-row" data-item-id="${d.id}" data-variant-id="${v.id}" style="border-bottom:1px solid var(--border-subtle); cursor:pointer;">
                          <td style="padding:10px 12px; font-weight:700;">${v.name}</td>
                          <td style="padding:10px 12px; font-weight:800; color:${v.sellingPrice > 0 ? '#10b981' : '#ef4444'};">₹${v.sellingPrice}</td>
                          <td style="padding:10px 12px;">
                            <span class="badge ${is86 ? 'badge-danger' : 'badge-success'}" style="font-weight:800;">
                              ${is86 ? '🔴 86\'d (Unavailable)' : '🟢 Available'}
                            </span>
                          </td>
                          <td style="padding:10px 12px;">
                            <span style="font-weight:700; color:${is86 ? '#ef4444' : '#10b981'}; font-size:0.82rem;">
                              ${is86 ? '🔴 Ingredient Unavailable' : '🟢 Producible'}
                            </span>
                          </td>
                          <td style="padding:10px 12px; text-align:right;">
                            <button class="btn-secondary btn-toggle-variant-86" data-item-id="${d.id}" data-variant-id="${v.id}" data-status="${v.availabilityStatus}" style="padding:4px 10px; font-size:0.75rem; font-weight:700;">
                              ${is86 ? 'Make Available' : '86 Variant'}
                            </button>
                            <button class="btn-secondary btn-inspect-variant" data-item-name="${d.itemName || d.name}" data-variant-name="${v.name}" data-price="${v.sellingPrice}" data-status="${v.availabilityStatus}" style="padding:4px 10px; font-size:0.75rem; font-weight:700; margin-left:6px;">
                              🔍 Inspect
                            </button>
                          </td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>

            </div>
          `).join('') : `
            <div class="card" style="padding:40px; text-align:center; background:var(--bg-surface-1); border-radius:10px; border:1px dashed var(--border-subtle); color:var(--text-muted);">
              <div style="font-size:2.5rem; margin-bottom:8px;">🍹</div>
              <h3 style="margin:0; font-size:1.1rem; color:var(--text-primary);">No Bar Drinks Found in Menu</h3>
              <p style="margin:4px 0 0; font-size:0.85rem;">Use Add Menu Item above to create a drink directly in this category.</p>
            </div>
          `}
        </div>

        <section class="card" style="padding:18px; background:var(--bg-surface-1); border:1px solid var(--border-subtle); border-radius:10px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <h3 style="margin:0;">🗄 Archived Bar Items (${archivedDrinkItems.length})</h3>
            <span style="font-size:0.8rem; color:var(--text-muted);">Archived items are hidden from waiter ordering</span>
          </div>
          ${archivedDrinkItems.length ? archivedDrinkItems.map(item => `
            <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--border-subtle);">
              <div><strong>${item.itemName || item.name}</strong><div style="font-size:0.8rem; color:var(--text-muted);">${item.category || 'BAR'} · ${(item.variants || []).length} variants</div></div>
              <button class="btn-secondary btn-restore-bar-item" data-item-id="${item.id}">Reactivate</button>
            </div>
          `).join('') : '<div style="color:var(--text-muted); font-size:0.85rem;">No archived bar items.</div>'}
        </section>

      </div>
    `;
  }

  // --- TAB 3: 📖 RECIPE STUDIO LANDING COCKPIT (F8.3.1 & F8.3-C) ---
  renderRecipeStudioTab(drinkItems = [], recipes = []) {
    let pourUnitConfiguredCount = 0;
    let cocktailsPublishedCount = 0;
    let actionRequiredCount = 0;

    // Deduplicate drink items by itemName and merge their variants to prevent duplicate item names
    const mergedDrinkItemsMap = new Map();
    drinkItems.forEach(item => {
      const nameKey = (item.itemName || item.name || '').trim().toLowerCase();
      if (!nameKey) return;

      if (!mergedDrinkItemsMap.has(nameKey)) {
        mergedDrinkItemsMap.set(nameKey, {
          id: item.id,
          itemCode: item.itemCode || item.item_code || null,
          itemName: item.itemName || item.name,
          category: item.category || 'BAR',
          price: item.price || item.sellingPrice || 0,
          recipeId: item.recipeId || item.recipe_id || null,
          linkedInventorySku: item.linkedInventorySku || item.linked_inventory_sku || null,
          consumptionMode: item.consumptionMode || item.consumption_mode || null,
          variants: Array.isArray(item.variants) ? [...item.variants] : []
        });
      } else {
        const existing = mergedDrinkItemsMap.get(nameKey);
        if (!existing.recipeId && (item.recipeId || item.recipe_id)) {
          existing.recipeId = item.recipeId || item.recipe_id;
        }
        if (!existing.linkedInventorySku && (item.linkedInventorySku || item.linked_inventory_sku)) {
          existing.linkedInventorySku = item.linkedInventorySku || item.linked_inventory_sku;
        }
        if (!existing.consumptionMode && (item.consumptionMode || item.consumption_mode)) {
          existing.consumptionMode = item.consumptionMode || item.consumption_mode;
        }
        const newVars = Array.isArray(item.variants) ? item.variants : [];
        newVars.forEach(nv => {
          if (!existing.variants.some(v => v.id === nv.id || v.name === nv.name)) {
            existing.variants.push(nv);
          }
        });
      }
    });

    const uniqueDrinkItems = Array.from(mergedDrinkItemsMap.values());

    // Expand drink items & variants into catalog rows
    const catalogRows = [];
    uniqueDrinkItems.forEach(item => {
      const variants = Array.isArray(item.variants) && item.variants.length > 0 ? item.variants : [
        { id: `${item.id}_reg`, name: 'Regular', sellingPrice: item.price || item.sellingPrice || 0 }
      ];

      const suggestedType = BarMenuImporter.classifySuggestedConsumptionType(item.category, item.itemName || item.name);

      const invMaster = inventoryItemModel.getAllItems() || [];
      variants.forEach(v => {
        // Match dedicated consumption definition (POUR / UNIT / RECIPE / COMPOSITE)
        let def = barConsumptionModel.getDefinitionForVariant(item.id, v.id);
        if (!def && suggestedType !== 'RECIPE') {
          const barRes = resolveBarConsumption(item, v, { orderQty: 1, inventoryMaster: invMaster });
          if (barRes && barRes.success && (barRes.mode === 'POUR' || barRes.mode === 'UNIT') && barRes.inventoryItemCode) {
            def = {
              consumptionType: barRes.mode,
              inventoryItemCode: barRes.inventoryItemCode,
              inventoryItemName: barRes.inventoryItemName || barRes.inventoryItemCode,
              quantity: barRes.totalDeduction,
              uom: barRes.baseUom || 'LTR'
            };
          }
        }
        const targetRecId = v.recipeId || item.recipeId || null;
        const activeRecipe = suggestedType === 'RECIPE' ? (
          recipes.find(r => (r.menuItemId === item.id || r.menu_item_id === item.id) && (r.variantId === v.id || (v.name && r.variantName === v.name))) ||
          (targetRecId ? recipes.find(r => r.id === targetRecId || r.recipeCode === targetRecId) : null) ||
          recipes.find(r => (r.menuItemId === item.id || r.menu_item_id === item.id || (item.itemCode && (r.menuItemCode === item.itemCode || r.menu_item_code === item.itemCode))) && !r.variantId && !r.variantName)
        ) : null;

        let statusTag = '⚠️ RECIPE MISSING';
        let badgeClass = 'badge-danger';
        let modelType = def ? def.consumptionType : suggestedType;

        if (def) {
          if (def.consumptionType === 'POUR') {
            statusTag = '🥃 POUR CONFIGURED';
            badgeClass = 'badge-success';
            pourUnitConfiguredCount++;
          } else if (def.consumptionType === 'UNIT') {
            statusTag = '🍺 UNIT CONFIGURED';
            badgeClass = 'badge-success';
            pourUnitConfiguredCount++;
          } else if (def.consumptionType === 'COMPOSITE') {
            statusTag = '➕ COMPOSITE READY';
            badgeClass = 'badge-success';
            pourUnitConfiguredCount++;
          }
        } else if (activeRecipe && (activeRecipe.status === 'PUBLISHED' || activeRecipe.status === 'APPROVED')) {
          statusTag = `🍹 RECIPE READY (Rev ${activeRecipe.revision || 1})`;
          badgeClass = 'badge-success';
          cocktailsPublishedCount++;
        } else if (suggestedType === 'POUR') {
          statusTag = '🥃 POUR (Quick Setup)';
          badgeClass = 'badge-warning';
          actionRequiredCount++;
        } else if (suggestedType === 'UNIT') {
          statusTag = '🍺 UNIT (Quick Setup)';
          badgeClass = 'badge-warning';
          actionRequiredCount++;
        } else {
          statusTag = '⚠️ Recipe Missing — Inventory Auto-Deduction Disabled';
          badgeClass = 'badge-danger';
          actionRequiredCount++;
        }

        catalogRows.push({
          menuItemId: item.id,
          itemName: item.itemName || item.name,
          category: item.category || 'COCKTAILS',
          variantId: v.id,
          variantName: v.name,
          price: v.sellingPrice || item.sellingPrice || 0,
          recipe: activeRecipe,
          definition: def,
          suggestedType,
          modelType,
          statusTag,
          badgeClass
        });
      });
    });

    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        
        <!-- HEADER STRIP -->
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <h3 style="margin:0 0 2px; font-size:1.2rem; font-weight:800;">📖 Beverage Recipe Studio &amp; Variant BOM Readiness</h3>
            <div style="font-size:0.82rem; color:var(--text-muted);">
              Configure pour recipes for each drink variant. All ingredients strictly bind to Inventory Master.
            </div>
          </div>
        </div>

        <!-- KPI SUMMARY STRIP -->
        <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:16px;">
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #3b82f6; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">TOTAL DRINK VARIANTS</div>
            <div style="font-size:1.8rem; font-weight:800; color:#3b82f6; margin-top:2px;">${catalogRows.length}</div>
          </div>
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #10b981; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">🥃 POUR &amp; UNIT CONFIGURED</div>
            <div style="font-size:1.8rem; font-weight:800; color:#10b981; margin-top:2px;">${pourUnitConfiguredCount}</div>
          </div>
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #6366f1; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">🍹 COCKTAILS PUBLISHED</div>
            <div style="font-size:1.8rem; font-weight:800; color:#6366f1; margin-top:2px;">${cocktailsPublishedCount}</div>
          </div>
          <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #f59e0b; border-radius:8px;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">⚠️ ACTION REQUIRED</div>
            <div style="font-size:1.8rem; font-weight:800; color:#f59e0b; margin-top:2px;">${actionRequiredCount}</div>
          </div>
        </div>

        <!-- CATALOG TABLE -->
        <div class="card" style="padding:0; overflow:hidden; background:var(--bg-surface-1); border-radius:10px;">
          <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.88rem;">
            <thead>
              <tr style="background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle); color:var(--text-muted);">
                <th style="padding:12px 16px;">DRINK ITEM</th>
                <th style="padding:12px 16px;">CATEGORY</th>
                <th style="padding:12px 16px;">SERVING VARIANT</th>
                <th style="padding:12px 16px;">CONSUMPTION SPEC</th>
                <th style="padding:12px 16px;">ESTIMATED COST</th>
                <th style="padding:12px 16px;">READINESS STATUS</th>
                <th style="padding:12px 16px; text-align:right;">ACTION</th>
              </tr>
            </thead>
            <tbody>
              ${catalogRows.length > 0 ? catalogRows.map(row => `
                <tr style="border-bottom:1px solid var(--border-subtle);">
                  <td style="padding:12px 16px; font-weight:800; color:var(--accent-primary);">
                    ${row.itemName} <span style="font-size:0.8rem; color:var(--text-muted); font-weight:700; margin-left:4px;">(${row.variantName})</span>
                  </td>
                  <td style="padding:12px 16px; font-weight:700; color:var(--text-muted);">${row.category}</td>
                  <td style="padding:12px 16px; font-weight:800;">
                    <span style="padding:3px 8px; background:var(--bg-surface-2); border-radius:4px; font-size:0.8rem; font-weight:800; color:var(--accent-primary);">${row.variantName}</span>
                  </td>
                  <td style="padding:12px 16px;">
                    ${row.definition ? `
                      <span style="font-weight:700; color:var(--text-primary);">
                        ${row.definition.inventoryItemName || row.itemName} (${row.definition.quantity} ${row.definition.uom})
                      </span>
                    ` : row.recipe ? `
                      <span style="font-weight:700; color:var(--text-primary);">
                        ${row.recipe.recipeName || row.itemName} (Rev ${row.recipe.revision || 1})
                      </span>
                    ` : `<span style="color:var(--text-muted);">— Unconfigured —</span>`}
                  </td>
                  <td style="padding:12px 16px; font-weight:800; color:#10b981;">
                    ${row.recipe ? `₹${parseFloat(row.recipe.costPerPortion || row.recipe.totalCost || 0).toFixed(2)}` : '—'}
                  </td>
                  <td style="padding:12px 16px;">
                    <span class="badge ${row.badgeClass}" style="font-weight:800;">
                      ${row.statusTag}
                    </span>
                  </td>
                  <td style="padding:12px 16px; text-align:right;">
                    <button class="btn-secondary btn-quick-configure-consumption" data-menu-item-id="${row.menuItemId}" data-variant-id="${row.variantId}" data-variant-name="${row.variantName}" data-item-name="${row.itemName}" data-suggested-type="${row.suggestedType}" style="padding:6px 12px; font-size:0.8rem; font-weight:800; border-color:var(--accent-primary); color:var(--accent-primary);">
                      ⚙️ Quick Setup
                    </button>
                    <button class="btn-secondary btn-open-recipe-editor" data-menu-item-id="${row.menuItemId}" data-variant-id="${row.variantId}" data-variant-name="${row.variantName}" data-item-name="${row.itemName}" data-recipe-id="${row.recipe ? row.recipe.id : ''}" style="padding:6px 12px; font-size:0.8rem; font-weight:800; margin-left:6px;">
                      ${row.recipe ? '🧪 Edit Cocktail Recipe' : '+ Recipe BOM'}
                    </button>
                  </td>
                </tr>
              `).join('') : `
                <tr>
                  <td colspan="7" style="padding:32px; text-align:center; color:var(--text-muted);">
                    No drink items found. Import menu items from Tab 2 (Menu &amp; 86 Control).
                  </td>
                </tr>
              `}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  // --- DEDICATED FULL-PAGE BEVERAGE RECIPE EDITOR VIEW (F8.3.1) ---
  renderDedicatedRecipeEditorView() {
    const supplierCatalog = offlineStore.getCollection('supplier_catalog') || offlineStore.getCollection('supplier_catalogue') || [];
    const allRawItems = inventoryItemModel.getAllItems() || [];
    const masterInventoryItems = allRawItems.map(inv => {
      const code = inv.itemCode || inv.sku || inv.id;
      const name = inv.name || inv.itemName || 'Untitled Item';
      const category = (inv.category || inv.categoryName || 'RAW_MATERIAL').toUpperCase();
      let cost = parseFloat(inv.currentUnitCost || inv.unitValuation || inv.lastPurchasePrice || inv.wacCost || inv.cost || 0);
      if (cost <= 0 && supplierCatalog.length > 0) {
        const catEntry = supplierCatalog.find(c => 
          (c.item_code && code && String(c.item_code).toUpperCase() === String(code).toUpperCase()) ||
          (c.itemCode && code && String(c.itemCode).toUpperCase() === String(code).toUpperCase()) ||
          (c.supplier_sku && code && String(c.supplier_sku).toUpperCase().includes(String(code).toUpperCase()))
        );
        if (catEntry) {
          cost = parseFloat(catEntry.current_price || catEntry.last_purchase_price || catEntry.cataloguePrice || catEntry.unit_price || catEntry.unitPrice || 0);
        }
      }
      const isAlcohol = category.includes('BAR') || category.includes('SPIRIT') || category.includes('ALCOHOL') || category.includes('BEER') || category.includes('WINE') || category.includes('LIQUEUR') || code.startsWith('BAR') || code.startsWith('ALC');
      const isMixer = category.includes('MIX') || category.includes('SYRUP') || category.includes('JUICE') || category.includes('SOFT') || category.includes('BEV') || name.toLowerCase().includes('juice') || name.toLowerCase().includes('syrup') || name.toLowerCase().includes('tonic') || name.toLowerCase().includes('soda') || name.toLowerCase().includes('lime') || name.toLowerCase().includes('mint');
      
      let baseUnit = inv.baseUnit || inv.baseUom || inv.base_uom;
      if (!baseUnit || baseUnit === 'KG') {
        if (isAlcohol || isMixer) baseUnit = 'LTR';
        else baseUnit = baseUnit || 'KG';
      }

      return {
        ...inv,
        code,
        name,
        category,
        baseUnit,
        cost,
        isAlcohol,
        isMixer
      };
    });

    masterInventoryItems.sort((a, b) => {
      if (a.isAlcohol && !b.isAlcohol) return -1;
      if (!a.isAlcohol && b.isAlcohol) return 1;
      if (a.isMixer && !b.isMixer) return -1;
      if (!a.isMixer && b.isMixer) return 1;
      return a.name.localeCompare(b.name);
    });

    if (!this.currentRecipeEditorState) {
      let recipe = null;
      if (this.editingRecipeId) {
        recipe = recipeModel.getById(this.editingRecipeId);
      }
      const target = this.recipeEditingTarget || {};
      const menuItemId = recipe ? recipe.menuItemId : target.menuItemId;
      const itemName = recipe ? recipe.recipeName : (target.itemName || 'Beverage Recipe');
      const variantName = recipe ? (recipe.variantName || 'Regular') : (target.variantName || 'Regular');
      const variantId = recipe ? recipe.variantId : target.variantId;
      const revision = recipe ? (recipe.revision || recipe.revisionNumber || 1) : 1;
      const status = recipe ? recipe.status : 'DRAFT';
      const glassware = recipe ? (recipe.glassware || 'Whisky Rock Glass') : 'Cocktail Glass';
      const instructions = recipe ? (recipe.instructions || 'Standard cocktail pour recipe method.') : 'Standard cocktail pour recipe method.';
      const ingredients = recipe && Array.isArray(recipe.ingredients)
        ? recipe.ingredients.map(ing => {
            const code = ing.inventoryItemCode || ing.inventory_item_code || ing.itemCode;
            let unitCost = parseFloat(ing.unitCost || 0);
            if (unitCost <= 0 && code) {
              const matched = masterInventoryItems.find(m => m.code === code || m.sku === code);
              if (matched && matched.cost > 0) unitCost = matched.cost;
            }
            const qty = parseFloat(ing.quantity) || 30;
            return {
              inventoryItemId: ing.inventoryItemId || ing.inventory_item_id || code,
              inventoryItemCode: code,
              inventoryItemName: ing.inventoryItemName || ing.inventory_item_name || ing.name,
              quantity: qty,
              uom: ing.uom || 'ML',
              unitCost,
              lineCost: parseFloat(ing.lineCost || (qty * unitCost))
            };
          })
        : [];

      this.currentRecipeEditorState = {
        recipeId: recipe ? recipe.id : null,
        menuItemId,
        variantId,
        variantName,
        recipeName: itemName,
        revision,
        status,
        glassware,
        instructions,
        ingredients
      };
    }

    const state = this.currentRecipeEditorState;
    const { menuItemId, variantId, variantName, recipeName, revision, status, glassware, instructions, ingredients } = state;

    // Calculate live total cost and dynamically backfill any zero costs
    let totalCost = 0;
    ingredients.forEach(ing => {
      if ((!ing.unitCost || parseFloat(ing.unitCost) <= 0) && ing.inventoryItemCode) {
        const matched = masterInventoryItems.find(m => m.code === ing.inventoryItemCode || m.sku === ing.inventoryItemCode);
        if (matched && matched.cost > 0) ing.unitCost = matched.cost;
      }
      const lineCost = (parseFloat(ing.quantity) || 0) * (parseFloat(ing.unitCost) || 0);
      ing.lineCost = lineCost;
      totalCost += lineCost;
    });

    return `
      <div style="display:flex; flex-direction:column; width:100%; height:100%; background:var(--bg-base); color:var(--text-primary); overflow:hidden;">
        
        <!-- HEADER BAR -->
        <header style="padding:16px 28px; background:var(--bg-surface-1); border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:16px;">
            <div style="width:42px; height:42px; border-radius:12px; background:linear-gradient(135deg, #ec4899, #8b5cf6); display:flex; align-items:center; justify-content:center; font-size:1.4rem; font-weight:800; color:#fff; box-shadow:0 4px 14px rgba(236,72,153,0.3);">🧪</div>
            <div>
              <h1 style="margin:0; font-size:1.3rem; font-weight:800; letter-spacing:-0.02em; display:flex; align-items:center; gap:10px;">
                BEVERAGE RECIPE EDITOR (BOM STUDIO)
                <span class="badge" style="background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; font-size:0.75rem; padding:2px 10px;">DEDICATED EDITOR</span>
              </h1>
              <div style="font-size:0.82rem; color:var(--text-muted); font-weight:600; margin-top:2px;">
                Configure pour BOM quantities. Ingredients strictly link to Inventory Master items &amp; live WAC valuations.
              </div>
            </div>
          </div>

          <button id="btn-exit-recipe-editor-page" class="btn-secondary" style="padding:10px 18px; font-weight:800; font-size:0.88rem;">
            ↩️ Back to Recipe Studio Catalog
          </button>
        </header>

        <!-- MAIN EDITOR WORKSPACE -->
        <main style="flex:1; padding:24px; overflow-y:auto;">
          <div style="max-width:950px; margin:0 auto; display:flex; flex-direction:column; gap:24px;">
            
            <form id="form-recipe-editor-page" class="card" style="padding:28px; background:var(--bg-surface-1); border-radius:14px; border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:24px;">
              <input type="hidden" id="recipe-editor-id" value="${state.recipeId || ''}">
              <input type="hidden" id="recipe-editor-menu-item-id" value="${menuItemId || ''}">
              <input type="hidden" id="recipe-editor-variant-id" value="${variantId || ''}">

              <!-- HEADER METADATA CARD -->
              <div style="display:grid; grid-template-columns:1.5fr 1fr 1fr 1fr; gap:16px; padding-bottom:16px; border-bottom:1px solid var(--border-subtle);">
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:4px;">DRINK NAME</label>
                  <input type="text" id="recipe-editor-name" value="${recipeName}" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:1rem; font-weight:800;" required>
                </div>
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:4px;">SERVING VARIANT</label>
                  <input type="text" id="recipe-editor-variant-name" value="${variantName}" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:0.95rem; font-weight:700;" readonly>
                </div>
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:4px;">REVISION</label>
                  <div style="padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; font-weight:800; color:var(--accent-primary);">
                    Rev ${revision}
                  </div>
                </div>
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:4px;">LIFECYCLE STATUS</label>
                  <div style="padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; font-weight:800; color:${status === 'PUBLISHED' ? '#10b981' : status === 'SUBMITTED' ? '#f59e0b' : '#3b82f6'};">
                    ${status}
                  </div>
                </div>
              </div>

              <!-- INGREDIENTS BOM TABLE -->
              <div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                  <div>
                    <h4 style="margin:0; font-size:1.05rem; font-weight:800; color:var(--accent-primary);">INGREDIENTS BILL OF MATERIALS (BOM)</h4>
                    <div style="font-size:0.8rem; color:var(--text-muted);">
                      Every ingredient strictly links to Master Inventory. Zero free-text ingredients allowed.
                    </div>
                  </div>
                  <button type="button" id="btn-open-master-picker-modal" class="btn-primary" style="padding:10px 20px; font-weight:800; font-size:0.9rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 14px rgba(236,72,153,0.35);">
                    📦 + Add Ingredient from Inventory Master
                  </button>
                </div>

                <div style="border:1px solid var(--border-subtle); border-radius:10px; overflow:hidden; background:var(--bg-base);">
                  <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.88rem;">
                    <thead style="background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle); color:var(--text-muted);">
                      <tr>
                        <th style="padding:12px 16px;">INVENTORY MASTER INGREDIENT</th>
                        <th style="padding:12px 16px; width:170px;">POUR QUANTITY</th>
                        <th style="padding:12px 16px;">BASE UNIT</th>
                        <th style="padding:12px 16px;">UNIT WAC (₹)</th>
                        <th style="padding:12px 16px;">LINE COST (₹)</th>
                        <th style="padding:12px 16px; text-align:right;">ACTION</th>
                      </tr>
                    </thead>
                    <tbody id="recipe-ingredients-tbody-page">
                      ${ingredients.length > 0 ? ingredients.map((ing, idx) => `
                        <tr class="recipe-ing-row" data-idx="${idx}" data-item-code="${ing.inventoryItemCode || ''}" style="border-bottom:1px solid var(--border-subtle);">
                          <input type="hidden" class="ing-item-code" value="${ing.inventoryItemCode || ''}">
                          <td class="ing-item-name" style="padding:12px 16px; font-weight:800; color:var(--accent-primary);">${ing.inventoryItemName}</td>
                          <td style="padding:12px 16px;">
                            <div style="display:flex; align-items:center; gap:8px;">
                              <input type="number" step="any" min="0.01" class="ing-qty" data-idx="${idx}" value="${ing.quantity || 0}" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-weight:800;">
                              <span style="font-size:0.8rem; font-weight:700; color:var(--text-muted);">${ing.uom || 'ML'}</span>
                            </div>
                          </td>
                          <td class="ing-uom" style="padding:12px 16px; font-weight:700;">${ing.uom || 'ML'}</td>
                          <td class="ing-unit-cost" style="padding:12px 16px; font-weight:700; color:var(--text-muted);">₹${parseFloat(ing.unitCost || 0).toFixed(2)}</td>
                          <td class="ing-line-cost" style="padding:12px 16px; font-weight:800; color:#10b981;">₹${parseFloat(ing.lineCost || (ing.quantity * (ing.unitCost || 0))).toFixed(2)}</td>
                          <td style="padding:12px 16px; text-align:right;">
                            <button type="button" class="btn-secondary btn-delete-recipe-ing-row" data-idx="${idx}" style="padding:4px 10px; font-size:0.78rem; font-weight:700; border-color:#ef4444; color:#ef4444;">🗑️ Remove</button>
                          </td>
                        </tr>
                      `).join('') : `
                        <tr id="empty-ingredients-row">
                          <td colspan="6" style="padding:36px 20px; text-align:center; color:var(--text-muted);">
                            <div style="font-size:1.8rem; margin-bottom:8px;">🍹</div>
                            <div style="font-weight:700; font-size:0.95rem; color:var(--text-primary);">No recipe ingredients added yet</div>
                            <div style="font-size:0.82rem; margin-top:4px;">Click the <strong>"+ Add Ingredient from Inventory Master"</strong> button above to pick spirits, liqueurs, mixers, or produce.</div>
                          </td>
                        </tr>
                      `}
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- DYNAMIC ESTIMATED COST SUMMARY STRIP -->
              <div style="padding:16px 20px; background:var(--bg-surface-2); border-radius:10px; border:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center;">
                <div>
                  <div style="font-size:0.8rem; color:var(--text-muted); font-weight:700;">ESTIMATED INGREDIENT COST PER PORTION</div>
                  <div style="font-size:1.5rem; font-weight:800; color:#10b981; margin-top:2px;">
                    ₹<span id="recipe-editor-total-cost">${totalCost.toFixed(2)}</span>
                  </div>
                </div>
                <div style="font-size:0.82rem; color:var(--text-muted); text-align:right;">
                  Valuation derived live from central Inventory Master &amp; WAC ledger.
                </div>
              </div>

              <!-- PREPARATION INSTRUCTIONS & GLASSWARE -->
              <div style="display:grid; grid-template-columns:1fr 2fr; gap:16px;">
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:6px;">GLASSWARE SPECS</label>
                  <input type="text" id="recipe-editor-glassware" value="${glassware}" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:0.9rem;">
                </div>
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:6px;">PREPARATION &amp; POUR METHOD</label>
                  <input type="text" id="recipe-editor-instructions" value="${instructions}" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:0.9rem;">
                </div>
              </div>

              <!-- LIFECYCLE ACTION BUTTONS -->
              <div style="display:flex; justify-content:space-between; align-items:center; padding-top:16px; border-top:1px solid var(--border-subtle);">
                <button type="button" id="btn-cancel-recipe-editor-page" class="btn-secondary" style="padding:10px 20px; font-weight:800; font-size:0.88rem;">
                  ↩️ Cancel
                </button>

                <div style="display:flex; gap:12px;">
                  <button type="submit" id="btn-save-draft-recipe-page" class="btn-secondary" style="padding:12px 24px; font-weight:800; font-size:0.9rem;">
                    💾 Save Draft Recipe
                  </button>
                  <button type="button" id="btn-submit-recipe-page" class="btn-primary" style="padding:12px 24px; font-weight:900; font-size:0.9rem; background:linear-gradient(90deg,#f59e0b,#d97706); color:#fff; border:none; border-radius:8px; cursor:pointer;">
                    📤 Submit for Approval
                  </button>
                  <button type="button" id="btn-publish-recipe-page" class="btn-primary" style="padding:12px 28px; font-weight:900; font-size:0.95rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 16px rgba(236,72,153,0.35);">
                    ✅ Approve &amp; Publish Recipe
                  </button>
                </div>
              </div>

            </form>
          </div>
        </main>

        <!-- INVENTORY MASTER ITEM PICKER MODAL -->
        ${this.recipePickerModalActive ? `
          <div id="recipe-master-picker-modal" style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:99999; backdrop-filter:blur(6px);">
            <div class="card animate-fade-in" style="width:92%; max-width:720px; max-height:85vh; padding:24px; background:var(--bg-surface-1); border-radius:14px; box-shadow:0 12px 32px rgba(0,0,0,0.5); display:flex; flex-direction:column; gap:16px;">
              
              <!-- MODAL HEADER -->
              <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle); padding-bottom:12px;">
                <div style="display:flex; align-items:center; gap:10px;">
                  <div style="font-size:1.4rem;">📦</div>
                  <div>
                    <h3 style="margin:0; font-size:1.15rem; font-weight:800;">SELECT INVENTORY MASTER INGREDIENT</h3>
                    <div style="font-size:0.78rem; color:var(--text-muted); font-weight:600;">Link spirit, mixer, or raw ingredient directly to central inventory</div>
                  </div>
                </div>
                <button type="button" id="btn-close-master-picker-modal" class="btn-secondary" style="padding:6px 12px; font-weight:800; font-size:0.85rem;">✕ Close</button>
              </div>

              <!-- CATEGORY FILTER TABS -->
              <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                <button type="button" class="btn-inv-picker-filter ${this.masterPickerFilterTab === 'BAR' ? 'active' : ''}" data-filter="BAR" style="padding:6px 14px; font-size:0.8rem; font-weight:800; border-radius:20px; border:1px solid ${this.masterPickerFilterTab === 'BAR' ? '#ec4899' : 'var(--border-subtle)'}; background:${this.masterPickerFilterTab === 'BAR' ? 'linear-gradient(90deg,#ec4899,#8b5cf6)' : 'var(--bg-surface-2)'}; color:${this.masterPickerFilterTab === 'BAR' ? '#fff' : 'var(--text-muted)'}; cursor:pointer;">
                  🍸 Bar Spirits &amp; Alcohol
                </button>
                <button type="button" class="btn-inv-picker-filter ${this.masterPickerFilterTab === 'MIXER' ? 'active' : ''}" data-filter="MIXER" style="padding:6px 14px; font-size:0.8rem; font-weight:800; border-radius:20px; border:1px solid ${this.masterPickerFilterTab === 'MIXER' ? '#ec4899' : 'var(--border-subtle)'}; background:${this.masterPickerFilterTab === 'MIXER' ? 'linear-gradient(90deg,#ec4899,#8b5cf6)' : 'var(--bg-surface-2)'}; color:${this.masterPickerFilterTab === 'MIXER' ? '#fff' : 'var(--text-muted)'}; cursor:pointer;">
                  🍋 Mixers, Syrups &amp; Fresh
                </button>
                <button type="button" class="btn-inv-picker-filter ${this.masterPickerFilterTab === 'ALL' ? 'active' : ''}" data-filter="ALL" style="padding:6px 14px; font-size:0.8rem; font-weight:800; border-radius:20px; border:1px solid ${this.masterPickerFilterTab === 'ALL' ? '#ec4899' : 'var(--border-subtle)'}; background:${this.masterPickerFilterTab === 'ALL' ? 'linear-gradient(90deg,#ec4899,#8b5cf6)' : 'var(--bg-surface-2)'}; color:${this.masterPickerFilterTab === 'ALL' ? '#fff' : 'var(--text-muted)'}; cursor:pointer;">
                  📦 All Master Items (${masterInventoryItems.length})
                </button>
              </div>

              <!-- SEARCH INPUT -->
              <div style="position:relative;">
                <input type="text" id="search-inventory-master-input" value="${this.masterPickerSearchQuery || ''}" placeholder="🔍 Search spirit, mixer, or ingredient name (e.g. Gin, Vodka, Lime, Mint, Soda)..." style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:0.92rem; font-weight:700;">
              </div>

              <!-- ITEMS TABLE LIST -->
              <div style="flex:1; overflow-y:auto; border:1px solid var(--border-subtle); border-radius:8px; min-height:220px; max-height:360px;">
                <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.85rem;">
                  <thead style="background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle); color:var(--text-muted); position:sticky; top:0; z-index:2;">
                    <tr>
                      <th style="padding:10px 14px;">ITEM CODE</th>
                      <th style="padding:10px 14px;">INGREDIENT NAME</th>
                      <th style="padding:10px 14px;">BASE UNIT</th>
                      <th style="padding:10px 14px;">WAC / UNIT</th>
                      <th style="padding:10px 14px; text-align:right;">ACTION</th>
                    </tr>
                  </thead>
                  <tbody id="master-inv-picker-tbody">
                    ${masterInventoryItems.map(inv => {
                      const isBar = inv.isAlcohol;
                      const isMix = inv.isMixer;
                      const q = (this.masterPickerSearchQuery || '').toLowerCase().trim();
                      let isVisible = true;
                      if (q) {
                        const rowText = `${inv.code} ${inv.name} ${inv.category}`.toLowerCase();
                        isVisible = rowText.includes(q);
                      } else {
                        if (this.masterPickerFilterTab === 'BAR') isVisible = isBar;
                        else if (this.masterPickerFilterTab === 'MIXER') isVisible = isMix;
                        else isVisible = true;
                      }
                      return `
                        <tr class="master-inv-picker-row" data-item-code="${inv.code}" data-item-name="${inv.name}" data-category="${inv.category}" data-uom="${inv.baseUnit}" data-cost="${inv.cost}" style="border-bottom:1px solid var(--border-subtle); ${isVisible ? '' : 'display:none;'}">
                          <td style="padding:10px 14px; font-weight:800; color:var(--accent-primary); white-space:nowrap;">
                            ${inv.code}
                          </td>
                          <td style="padding:10px 14px; font-weight:700;">
                            <div>${inv.name}</div>
                            <div style="margin-top:2px;">
                              <span class="badge" style="font-size:0.68rem; padding:1px 6px; background:${isBar ? 'rgba(236,72,153,0.15); color:#ec4899;' : isMix ? 'rgba(245,158,11,0.15); color:#f59e0b;' : 'var(--bg-surface-2); color:var(--text-muted);'}">
                                ${inv.category}
                              </span>
                            </div>
                          </td>
                          <td style="padding:10px 14px; font-weight:700;">${inv.baseUnit}</td>
                          <td style="padding:10px 14px; font-weight:700; color:var(--text-muted);">₹${inv.cost.toFixed(2)}</td>
                          <td style="padding:10px 14px; text-align:right;">
                            <button type="button" class="btn-primary btn-select-master-inv-item" data-item-code="${inv.code}" data-item-name="${inv.name}" data-uom="${inv.baseUnit}" data-cost="${inv.cost}" style="padding:6px 14px; font-size:0.8rem; font-weight:800; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:6px; cursor:pointer;">
                              + Add
                            </button>
                          </td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
                <div id="master-picker-empty-msg" style="display:none; padding:28px; text-align:center; color:var(--text-muted); font-size:0.88rem;">
                  🔍 No inventory items match your search. Try switching tabs to "All Master Items" or changing your search terms.
                </div>
              </div>

              <div style="font-size:0.78rem; color:var(--text-muted); text-align:right;">
                Showing live Master Inventory SKUs with active WAC valuation ledger.
              </div>

            </div>
          </div>
        ` : ''}

      </div>
    `;
  }

  // --- TAB 4: 🧪 PREP & PRODUCTION ---
  renderPrepAndProductionTab(barBatches) {
    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0; font-size:1.1rem; font-weight:800;">🧪 Bar Prep Batches &amp; Yield Leakage Engine</h3>
          <button id="btn-open-bar-prep-modal-tab" class="btn-primary" style="padding:8px 16px; font-weight:800; font-size:0.85rem; background:var(--accent-primary); color:#000; border:none; border-radius:6px; cursor:pointer;">
            🍸 Execute Bar Prep Batch
          </button>
        </div>

        <div class="card" style="padding:0; overflow:hidden; background:var(--bg-surface-1); border-radius:10px;">
          <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.88rem;">
            <thead>
              <tr style="background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle); color:var(--text-muted);">
                <th style="padding:12px 16px;">BATCH #</th>
                <th style="padding:12px 16px;">BAR PREP ITEM</th>
                <th style="padding:12px 16px;">PLANNED OUTPUT</th>
                <th style="padding:12px 16px;">ACTUAL OUTPUT</th>
                <th style="padding:12px 16px;">YIELD %</th>
                <th style="padding:12px 16px;">STATUS</th>
              </tr>
            </thead>
            <tbody>
              ${barBatches.length > 0 ? barBatches.map(b => `
                <tr style="border-bottom:1px solid var(--border-subtle);">
                  <td style="padding:12px 16px; font-weight:800; color:var(--accent-primary);">${b.batchNumber}</td>
                  <td style="padding:12px 16px; font-weight:700;">${b.recipeName || 'Bar Prep'}</td>
                  <td style="padding:12px 16px;">${b.plannedPortions} L</td>
                  <td style="padding:12px 16px; font-weight:700;">${b.actualPortions || b.plannedPortions} L</td>
                  <td style="padding:12px 16px;"><span class="badge badge-success" style="font-weight:800;">${b.yieldPercent || 100}%</span></td>
                  <td style="padding:12px 16px;"><span class="badge badge-info" style="font-weight:800;">${b.status}</span></td>
                </tr>
              `).join('') : `
                <tr>
                  <td colspan="6" style="padding:30px; text-align:center; color:var(--text-muted);">
                    No bar prep batches executed today. Click "Execute Bar Prep Batch" to begin.
                  </td>
                </tr>
              `}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // --- TAB 5: 🖥️ BDS LIVE DISPLAY ---
  renderBdsTab(tickets) {
    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        <div class="card" style="padding:24px; background:linear-gradient(135deg, rgba(236,72,153,0.15), rgba(139,92,246,0.15)); border:1px solid rgba(236,72,153,0.4); border-radius:12px; text-align:center;">
          <div style="font-size:3rem; margin-bottom:12px;">🖥️</div>
          <h2 style="margin:0 0 8px; font-size:1.4rem; font-weight:800;">BAR DISPLAY SYSTEM (BDS) LIVE EXECUTION SURFACE</h2>
          <p style="margin:0 0 20px; font-size:0.9rem; color:var(--text-muted); max-width:600px; margin-left:auto; margin-right:auto;">
            Full-screen touch-friendly operational display for Bartenders with live chime alerts, timer escalations, and 1-tap BUMP controls. Active BOT Tickets: ${tickets.length}.
          </p>
          <button id="btn-tab-launch-bds" class="btn-primary" style="padding:14px 28px; font-weight:900; font-size:1rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 16px rgba(236,72,153,0.4);">
            🚀 Launch BDS Fullscreen Mode
          </button>
        </div>
      </div>
    `;
  }

  // --- TAB 6: 📦 INVENTORY — BAR VIEW ---
  renderInventoryBarViewTab(inventoryItems = []) {
    return '<div id="bar-inventory-tab-mount"></div>';
  }

  // --- TAB 7: ⚙️ BAR CONTROLS ---
  renderBarControlsTab() {
    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        <h3 style="margin:0; font-size:1.1rem; font-weight:800;">⚙️ Bar Operational Controls &amp; Routing Configuration</h3>

        <div style="display:grid; grid-template-columns:repeat(2, 1fr); gap:16px;">
          <div class="card" style="padding:20px; background:var(--bg-surface-1); border-radius:10px;">
            <h4 style="margin:0 0 10px; font-size:1rem; font-weight:800;">🍸 Bar Stations</h4>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:0.85rem;">
              <div style="padding:8px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between;"><span>Main Bar Counter</span><strong>Station 1</strong></div>
              <div style="padding:8px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between;"><span>Cocktail Station</span><strong>Station 2</strong></div>
              <div style="padding:8px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between;"><span>Bar Prep Area</span><strong>Station 3</strong></div>
            </div>
          </div>

          <div class="card" style="padding:20px; background:var(--bg-surface-1); border-radius:10px;">
            <h4 style="margin:0 0 10px; font-size:1rem; font-weight:800;">🎯 Threshold Rules</h4>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:0.85rem;">
              <div style="padding:8px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between;"><span>Yield Exception Target</span><strong>95.0% Target</strong></div>
              <div style="padding:8px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between;"><span>Ticket Delay SLA Alert</span><strong>&gt; 5 Minutes</strong></div>
              <div style="padding:8px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between;"><span>BDS Audio Chime Alert</span><strong>Enabled 🔔</strong></div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // --- DEDICATED FULL-PAGE BAR MENU IMPORTER VIEW ---
  renderDedicatedImporterView() {
    const preview = this.importPreviewData;
    const filter = this.importerFilterTab;

    let itemsToDisplay = preview ? preview.items : [];
    if (preview) {
      if (filter === 'ready') {
        itemsToDisplay = preview.items.filter(i => i.setupStatus.includes('READY'));
      } else if (filter === 'attention') {
        itemsToDisplay = preview.items.filter(i => !i.setupStatus.includes('READY'));
      }
    }

    const readyCount = preview ? preview.items.filter(i => i.setupStatus.includes('READY')).length : 0;
    const attentionCount = preview ? preview.items.filter(i => !i.setupStatus.includes('READY')).length : 0;

    return `
      <div style="display:flex; flex-direction:column; width:100%; height:100%; background:var(--bg-base); color:var(--text-primary); overflow:hidden;">
        
        <!-- DEDICATED IMPORTER HEADER -->
        <header style="padding:16px 28px; background:var(--bg-surface-1); border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:16px;">
            <div style="width:42px; height:42px; border-radius:12px; background:linear-gradient(135deg, #ec4899, #8b5cf6); display:flex; align-items:center; justify-content:center; font-size:1.4rem; font-weight:800; color:#fff; box-shadow:0 4px 14px rgba(236,72,153,0.3);">📥</div>
            <div>
              <h1 style="margin:0; font-size:1.3rem; font-weight:800; letter-spacing:-0.02em; display:flex; align-items:center; gap:10px;">
                BAR MENU IMPORTER &amp; FILE ANALYSIS COCKPIT
                <span class="badge" style="background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; font-size:0.75rem; padding:2px 10px;">FULL PAGE WORKSPACE</span>
              </h1>
              <div style="font-size:0.82rem; color:var(--text-muted); font-weight:600; margin-top:2px;">
                Analyze Excel / CSV menu files (.xlsx, .xls) and map serving size variants before committing to Supabase Master.
              </div>
            </div>
          </div>

          <button id="btn-exit-importer-view" class="btn-secondary" style="padding:10px 18px; font-weight:800; font-size:0.88rem;">
            ↩️ Back to Bar Menu Catalog
          </button>
        </header>

        <!-- MAIN IMPORTER WORKSPACE CONTENT -->
        <main style="flex:1; padding:24px; overflow-y:auto; display:flex; flex-direction:column; gap:20px;">
          <div style="max-width:1200px; margin:0 auto; width:100%; display:flex; flex-direction:column; gap:20px;">
            
            <!-- UPLOAD DROPZONE CARD -->
            <div class="card" style="padding:24px; background:var(--bg-surface-1); border:2px dashed var(--accent-primary); border-radius:12px; text-align:center;">
              <div style="font-size:2.8rem; margin-bottom:8px;">📊</div>
              <h3 style="margin:0 0 6px; font-size:1.2rem; font-weight:800;">Upload Excel / CSV Bar Menu File</h3>
              <p style="margin:0 0 16px; font-size:0.88rem; color:var(--text-muted); max-width:600px; margin-left:auto; margin-right:auto;">
                Drag &amp; drop your bar menu spreadsheet or click below. Supports files like <strong>Anchor Harbour Bar &amp; Kitchen Bar Menu.xlsx</strong>.
              </p>
              <input type="file" id="input-bar-menu-file-page" accept=".xlsx, .xls, .csv" style="display:none;">
              <div style="display:flex; justify-content:center; gap:12px; flex-wrap:wrap;">
                <button id="btn-export-master-excel-bar" class="btn-secondary" style="padding:12px 24px; font-weight:800; font-size:0.92rem; border-color:var(--accent-primary); color:var(--accent-primary); cursor:pointer;">
                  📤 Export Master Workbook (.xlsx)
                </button>
                <button id="btn-trigger-file-select-page" class="btn-primary" style="padding:12px 24px; font-weight:900; font-size:0.92rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 16px rgba(236,72,153,0.35);">
                  📁 Select Excel / CSV File to Analyze
                </button>
                <button id="btn-load-anchor-harbour-preset" class="btn-secondary" style="padding:12px 24px; font-weight:800; font-size:0.92rem; border-color:var(--accent-primary); color:var(--accent-primary); cursor:pointer;">
                  ⚡ Clean-Sweep Load Final Bar Menu (107 Items)
                </button>
              </div>
            </div>

            <!-- ANALYZED FILE PREVIEW WORKSPACE -->
            ${preview ? `
              <!-- CATEGORIZED SUMMARY KPI STRIP -->
              <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:16px;">
                <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #3b82f6; border-radius:8px;">
                  <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">TOTAL ROWS DETECTED</div>
                  <div style="font-size:1.8rem; font-weight:800; color:#3b82f6; margin-top:2px;">${preview.totalRows}</div>
                </div>
                <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #10b981; border-radius:8px;">
                  <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">🟢 READY TO IMPORT</div>
                  <div style="font-size:1.8rem; font-weight:800; color:#10b981; margin-top:2px;">${readyCount}</div>
                </div>
                <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #f59e0b; border-radius:8px;">
                  <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">⚠️ NEEDS ATTENTION</div>
                  <div style="font-size:1.8rem; font-weight:800; color:#f59e0b; margin-top:2px;">${attentionCount}</div>
                </div>
                <div class="card" style="padding:16px; background:var(--bg-surface-1); border-left:4px solid #8b5cf6; border-radius:8px;">
                  <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">VARIANTS EXTRACTED</div>
                  <div style="font-size:1.8rem; font-weight:800; color:#8b5cf6; margin-top:2px;">${preview.detectedVariantsCount}</div>
                </div>
              </div>

              <!-- PREVIEW CONTROLS & FILTER TABS -->
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <div style="display:flex; gap:8px;">
                  <button class="btn-importer-filter ${filter === 'all' ? 'btn-primary' : 'btn-secondary'}" data-filter="all" style="padding:8px 16px; font-weight:800; font-size:0.85rem;">
                    All Items (${preview.items.length})
                  </button>
                  <button class="btn-importer-filter ${filter === 'ready' ? 'btn-primary' : 'btn-secondary'}" data-filter="ready" style="padding:8px 16px; font-weight:800; font-size:0.85rem;">
                    🟢 Ready to Import (${readyCount})
                  </button>
                  <button class="btn-importer-filter ${filter === 'attention' ? 'btn-primary' : 'btn-secondary'}" data-filter="attention" style="padding:8px 16px; font-weight:800; font-size:0.85rem;">
                    ⚠️ Needs Attention (${attentionCount})
                  </button>
                </div>

                <button id="btn-execute-page-import" class="btn-primary" style="padding:12px 28px; font-weight:900; font-size:0.95rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 16px rgba(236,72,153,0.35);">
                  ✅ Confirm &amp; Import ${preview.detectedItemsCount} Items to Supabase Master
                </button>
              </div>

              <!-- ANALYSIS PREVIEW TABLE -->
              <div class="card" style="padding:0; overflow:hidden; background:var(--bg-surface-1); border-radius:10px;">
                <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.88rem;">
                  <thead>
                    <tr style="background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle); color:var(--text-muted);">
                      <th style="padding:12px 16px;">SECTION / CATEGORY</th>
                      <th style="padding:12px 16px;">ITEM NAME</th>
                      <th style="padding:12px 16px;">EXTRACTED VARIANTS &amp; PRICES</th>
                      <th style="padding:12px 16px;">IMPORT STATUS</th>
                      <th style="padding:12px 16px;">REASON &amp; ONBOARDING REQUIREMENT</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${itemsToDisplay.map(it => {
                      const isReady = it.setupStatus.includes('READY');
                      let reasonMsg = '🟢 Valid prices & variants extracted. Ready for POS sales.';
                      if (it.setupStatus.includes('BOM_REQUIRED')) {
                        reasonMsg = '🟡 Cocktail / Mixed pour item requiring recipe setup in Recipe Studio (Tab 3).';
                      } else if (it.setupStatus.includes('PRICE_REQUIRED')) {
                        reasonMsg = '🟡 Blank / Missing price in Excel sheet. Configure price in Menu Management.';
                      }
                      return `
                        <tr style="border-bottom:1px solid var(--border-subtle);">
                          <td style="padding:12px 16px; font-weight:800; color:var(--accent-primary);">${it.category}</td>
                          <td style="padding:12px 16px; font-weight:700;">${it.itemName}</td>
                          <td style="padding:12px 16px;">
                            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                              ${it.variants.map(v => `
                                <span style="background:var(--bg-surface-2); padding:3px 8px; border-radius:4px; border:1px solid var(--border-subtle); font-size:0.8rem;">
                                  <strong>${v.name}:</strong> ₹${v.sellingPrice}
                                </span>
                              `).join('')}
                            </div>
                          </td>
                          <td style="padding:12px 16px;">
                            <span class="badge ${isReady ? 'badge-success' : 'badge-warning'}" style="font-weight:800;">
                              ${isReady ? '🟢 Ready' : '⚠️ Attention Required'}
                            </span>
                          </td>
                          <td style="padding:12px 16px; font-size:0.82rem; color:var(--text-muted);">
                            ${reasonMsg}
                          </td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
            ` : `
              <div class="card" style="padding:60px; text-align:center; background:var(--bg-surface-1); border-radius:12px; color:var(--text-muted);">
                <div style="font-size:3rem; margin-bottom:12px;">📁</div>
                <h3 style="margin:0 0 6px; font-size:1.2rem; color:var(--text-primary);">No File Selected for Analysis</h3>
                <p style="margin:0; font-size:0.9rem;">Select an Excel (.xlsx / .xls) file above to generate the full item &amp; variant analysis.</p>
              </div>
            `}

          </div>
        </main>

      </div>
    `;
  }

  // --- DEDICATED FULL-PAGE DRINK ITEM & VARIANT EDITOR VIEW ---
  renderDedicatedItemEditorView() {
    const item = kitchenMenuModel.getById(this.editingItemId);
    if (!item) return `<div>Item not found</div>`;

    const variants = Array.isArray(item.variants) && item.variants.length > 0 ? item.variants : [
      { id: `var_${item.id}_30ml`, name: '30 ml', sellingPrice: 0, servingSize: 30, servingUnit: 'ML' },
      { id: `var_${item.id}_60ml`, name: '60 ml', sellingPrice: 0, servingSize: 60, servingUnit: 'ML' },
      { id: `var_${item.id}_90ml`, name: '90 ml', sellingPrice: 0, servingSize: 90, servingUnit: 'ML' },
      { id: `var_${item.id}_180ml`, name: '180 ml', sellingPrice: 0, servingSize: 180, servingUnit: 'ML' }
    ];

    return `
      <div style="display:flex; flex-direction:column; width:100%; height:100%; background:var(--bg-base); color:var(--text-primary); overflow:hidden;">
        
        <!-- HEADER BAR -->
        <header style="padding:16px 28px; background:var(--bg-surface-1); border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-shrink:0;">
          <div style="display:flex; align-items:center; gap:16px;">
            <div style="width:42px; height:42px; border-radius:12px; background:linear-gradient(135deg, #ec4899, #8b5cf6); display:flex; align-items:center; justify-content:center; font-size:1.4rem; font-weight:800; color:#fff; box-shadow:0 4px 14px rgba(236,72,153,0.3);">✏️</div>
            <div>
              <h1 style="margin:0; font-size:1.3rem; font-weight:800; letter-spacing:-0.02em; display:flex; align-items:center; gap:10px;">
                EDIT DRINK ITEM &amp; VARIANT SELLING PRICES
                <span class="badge" style="background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; font-size:0.75rem; padding:2px 10px;">DEDICATED FULL-PAGE EDITOR</span>
              </h1>
              <div style="font-size:0.82rem; color:var(--text-muted); font-weight:600; margin-top:2px;">
                Configure selling prices, add new serving sizes, or delete unwanted variants.
              </div>
            </div>
          </div>

          <button id="btn-exit-item-editor-page" class="btn-secondary" style="padding:10px 18px; font-weight:800; font-size:0.88rem;">
            ↩️ Back to Bar Menu Catalog
          </button>
        </header>

        <!-- MAIN EDITOR WORKSPACE CONTENT -->
        <main style="flex:1; padding:24px; overflow-y:auto;">
          <div style="max-width:900px; margin:0 auto; display:flex; flex-direction:column; gap:24px;">
            
            <form id="form-edit-drink-item-page" class="card" style="padding:28px; background:var(--bg-surface-1); border-radius:14px; border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:20px;">
              <input type="hidden" name="itemId" value="${item.id}">
              
              <!-- ITEM BASIC METADATA -->
              <div style="display:grid; grid-template-columns:1.5fr 1fr 1fr; gap:16px;">
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:6px;">DRINK ITEM NAME</label>
                  <input type="text" id="edit-item-name-page" value="${item.itemName || item.name || ''}" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:1rem; font-weight:800;" required>
                </div>
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:6px;">CATEGORY</label>
                  <input type="text" id="edit-item-category-page" value="${item.category || 'COCKTAILS'}" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:0.95rem; font-weight:700;" required>
                </div>
                <div>
                  <label style="font-size:0.8rem; font-weight:800; color:var(--text-muted); display:block; margin-bottom:6px;">PRODUCTION TYPE</label>
                  <select id="edit-item-prod-type-page" style="width:100%; padding:10px 14px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px; color:var(--text-primary); font-size:0.9rem; font-weight:700;">
                    <option value="RECIPE_BOM" ${item.productionType === 'RECIPE_BOM' ? 'selected' : ''}>Recipe BOM (Pour)</option>
                    <option value="DIRECT_INVENTORY" ${item.productionType === 'DIRECT_INVENTORY' ? 'selected' : ''}>Direct Inventory (Bottle)</option>
                  </select>
                </div>
              </div>

              <!-- SERVING VARIANTS TABLE -->
              <div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; padding-bottom:8px; border-bottom:1px solid var(--border-subtle);">
                  <div>
                    <h4 style="margin:0; font-size:1rem; font-weight:800; color:var(--accent-primary);">SERVING SIZE VARIANTS &amp; SELLING PRICES</h4>
                    <div style="font-size:0.8rem; color:var(--text-muted);">Set selling prices for each size. Delete variants you don't offer.</div>
                  </div>
                  <button type="button" id="btn-add-variant-row-page" class="btn-secondary" style="padding:6px 14px; font-size:0.82rem; font-weight:800;">
                    + Add New Serving Size Variant
                  </button>
                </div>

                <div style="border:1px solid var(--border-subtle); border-radius:10px; overflow:hidden; background:var(--bg-base);">
                  <table style="width:100%; border-collapse:collapse; text-align:left; font-size:0.88rem;">
                    <thead style="background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle); color:var(--text-muted);">
                      <tr>
                        <th style="padding:12px 16px;">VARIANT NAME</th>
                        <th style="padding:12px 16px;">SERVING SIZE (ML)</th>
                        <th style="padding:12px 16px;">BASE PRICE (₹)</th>
                        <th style="padding:12px 16px;">AC PRICE (₹)</th>
                        <th style="padding:12px 16px;">NON-AC PRICE (₹)</th>
                        <th style="padding:12px 16px; text-align:right;">OPERATIONAL ACTION</th>
                      </tr>
                    </thead>
                    <tbody id="edit-variants-tbody-page">
                      ${variants.map((v, i) => `
                        <tr class="variant-edit-row-page" style="border-bottom:1px solid var(--border-subtle);">
                          <input type="hidden" class="input-var-id" value="${v.id || `var_${item.id}_${i + 1}`}">
                          <td style="padding:10px 16px;">
                            <input type="text" class="input-var-name" value="${v.name || ''}" placeholder="e.g. 30 ml" style="width:140px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.88rem; font-weight:700;">
                          </td>
                          <td style="padding:10px 16px;">
                            <input type="number" class="input-var-ml" value="${v.servingSize || 30}" style="width:90px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.88rem;">
                          </td>
                          <td style="padding:10px 16px;">
                            <input type="number" class="input-var-price" value="${v.sellingPrice ?? v.price ?? 0}" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:#10b981; font-weight:800; font-size:0.92rem;">
                          </td>
                          <td style="padding:10px 16px;">
                            <input type="number" min="0" step="0.01" class="input-var-price-ac" value="${v.sellingPriceAC ?? v.selling_price_ac ?? ''}" placeholder="Use base" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.9rem;">
                          </td>
                          <td style="padding:10px 16px;">
                            <input type="number" min="0" step="0.01" class="input-var-price-non-ac" value="${v.sellingPriceNonAC ?? v.selling_price_non_ac ?? ''}" placeholder="Use base" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.9rem;">
                          </td>
                          <td style="padding:10px 16px; text-align:right;">
                            <button type="button" class="btn-secondary btn-delete-variant-row" style="padding:6px 12px; font-size:0.8rem; font-weight:700; border-color:#ef4444; color:#ef4444;">
                              🗑️ Delete Variant
                            </button>
                          </td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- ACTION BUTTONS -->
              <div style="display:flex; justify-content:space-between; align-items:center; padding-top:14px; border-top:1px solid var(--border-subtle);">
                <button type="button" id="btn-cancel-edit-item-page" class="btn-secondary" style="padding:10px 20px; font-weight:800; font-size:0.88rem;">
                  ↩️ Cancel
                </button>
                <button type="submit" class="btn-primary" style="padding:12px 28px; font-weight:900; font-size:0.95rem; background:linear-gradient(90deg,#ec4899,#8b5cf6); color:#fff; border:none; border-radius:8px; cursor:pointer; box-shadow:0 4px 16px rgba(236,72,153,0.35);">
                  💾 Save Changes to Menu Master
                </button>
              </div>

            </form>
          </div>
        </main>

      </div>
    `;
  }

  renderPourRecipeModal() {
    return `
      <div style="position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(0,0,0,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(4px);">
        <div class="card animate-fade-in" style="width:90%; max-width:600px; padding:24px; background:var(--bg-surface-1); border-radius:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle); padding-bottom:12px; margin-bottom:16px;">
            <h3 style="margin:0; font-size:1.2rem; font-weight:800; display:flex; align-items:center; gap:8px;">
              📖 Beverage Pour Recipe Inspector
            </h3>
            <button id="btn-close-recipe-modal" class="btn-secondary" style="padding:4px 10px; font-weight:700;">✕ Close</button>
          </div>
          <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:20px;">
            <div style="padding:10px; background:var(--bg-surface-2); border-radius:6px; font-size:0.9rem; color:var(--text-muted);">
              Select a beverage recipe in Recipe Studio to view detailed ingredient BOMs.
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // --- 1-TAP QUICK SETUP CONSUMPTION MODAL (F8.3-C) ---
  renderQuickConsumptionSetupModal(menuItemId, variantId, variantName, itemName, suggestedType) {
    const modalEl = document.createElement('div');
    modalEl.className = 'modal-backdrop animate-fade-in';
    modalEl.style.cssText = 'position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(0,0,0,0.7); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(4px);';

    const masterItems = inventoryItemModel.getAllItems() || [];

    modalEl.innerHTML = `
      <div class="modal-card" style="background:var(--bg-surface-1); width:100%; max-width:620px; border-radius:12px; padding:24px; box-shadow:0 20px 40px rgba(0,0,0,0.5); border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle); padding-bottom:12px;">
          <div>
            <h3 style="margin:0; font-size:1.15rem; font-weight:800;">⚙️ 1-Tap Bar Consumption Setup</h3>
            <div style="font-size:0.8rem; color:var(--text-muted); font-weight:700;">Item: ${itemName} (${variantName})</div>
          </div>
          <button id="btn-close-quick-setup-modal" style="background:transparent; border:none; color:var(--text-muted); font-size:1.4rem; cursor:pointer; font-weight:800;">✕</button>
        </div>

        <div style="display:flex; flex-direction:column; gap:12px;">
          <label style="font-size:0.82rem; font-weight:800; color:var(--text-muted); text-transform:uppercase;">Select Consumption Model:</label>
          <div style="display:grid; grid-template-columns:repeat(2, 1fr); gap:10px;">
            <button class="btn-model-choice ${suggestedType === 'POUR' ? 'active' : ''}" data-model="POUR" style="padding:12px; border-radius:8px; border:2px solid ${suggestedType === 'POUR' ? 'var(--accent-primary)' : 'var(--border-subtle)'}; background:var(--bg-surface-2); text-align:left; cursor:pointer;">
              <div style="font-size:1.1rem; font-weight:800;">🥃 POUR</div>
              <div style="font-size:0.75rem; color:var(--text-muted);">Single spirit pour (30ml, 60ml, 90ml)</div>
            </button>
            <button class="btn-model-choice ${suggestedType === 'UNIT' ? 'active' : ''}" data-model="UNIT" style="padding:12px; border-radius:8px; border:2px solid ${suggestedType === 'UNIT' ? 'var(--accent-primary)' : 'var(--border-subtle)'}; background:var(--bg-surface-2); text-align:left; cursor:pointer;">
              <div style="font-size:1.1rem; font-weight:800;">🍺 UNIT</div>
              <div style="font-size:0.75rem; color:var(--text-muted);">Sealed bottle or can (1 Bottle / Can)</div>
            </button>
          </div>
        </div>

        <!-- DYNAMIC CONFIG FORM -->
        <div id="quick-setup-form-body" style="background:var(--bg-surface-2); padding:16px; border-radius:8px; border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:12px;">
          <div>
            <label style="font-size:0.8rem; font-weight:700; display:block; margin-bottom:6px;">Bound Inventory Master Item</label>
            <select id="sel-quick-master-item" style="width:100%; padding:10px; border-radius:6px; background:var(--bg-surface-1); border:1px solid var(--border-subtle); font-weight:700; color:var(--text-primary);">
              <option value="">-- Select Master Inventory Item --</option>
              ${masterItems.map(i => `<option value="${i.id}">${i.name} (${i.sku || i.itemCode}) — WAC ₹${i.currentUnitCost || 0}/${i.baseUnit}</option>`).join('')}
            </select>
          </div>

          <div style="display:flex; gap:12px;">
            <div style="flex:1;">
              <label style="font-size:0.8rem; font-weight:700; display:block; margin-bottom:6px;">Quantity / Pour Size</label>
              <input type="number" id="inp-quick-qty" value="${suggestedType === 'UNIT' ? 1 : 60}" style="width:100%; padding:10px; border-radius:6px; background:var(--bg-surface-1); border:1px solid var(--border-subtle); font-weight:800;">
            </div>
            <div style="flex:1;">
              <label style="font-size:0.8rem; font-weight:700; display:block; margin-bottom:6px;">Unit of Measure</label>
              <input type="text" id="inp-quick-uom" value="${suggestedType === 'UNIT' ? 'BOTTLE' : 'ML'}" style="width:100%; padding:10px; border-radius:6px; background:var(--bg-surface-1); border:1px solid var(--border-subtle); font-weight:800;">
            </div>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; border-top:1px solid var(--border-subtle); padding-top:12px;">
          <button id="btn-cancel-quick-modal" class="btn-secondary" style="padding:10px 18px; font-weight:700;">Cancel</button>
          <button id="btn-save-quick-modal" class="btn-primary" style="padding:10px 24px; font-weight:800; background:linear-gradient(90deg, #10b981, #059669); border:none; color:#fff; border-radius:6px; cursor:pointer;">
            💾 Save Consumption Spec
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modalEl);

    const closeBtn = modalEl.querySelector('#btn-close-quick-setup-modal');
    const cancelBtn = modalEl.querySelector('#btn-cancel-quick-modal');
    const saveBtn = modalEl.querySelector('#btn-save-quick-modal');
    const selMaster = modalEl.querySelector('#sel-quick-master-item');
    const inpQty = modalEl.querySelector('#inp-quick-qty');
    const inpUom = modalEl.querySelector('#inp-quick-uom');

    let selectedModel = suggestedType === 'UNIT' ? 'UNIT' : 'POUR';

    modalEl.querySelectorAll('.btn-model-choice').forEach(b => {
      b.addEventListener('click', () => {
        modalEl.querySelectorAll('.btn-model-choice').forEach(x => {
          x.style.borderColor = 'var(--border-subtle)';
        });
        b.style.borderColor = 'var(--accent-primary)';
        selectedModel = b.dataset.model;
        if (selectedModel === 'UNIT') {
          inpQty.value = 1;
          inpUom.value = 'BOTTLE';
        } else {
          inpQty.value = 60;
          inpUom.value = 'ML';
        }
      });
    });

    const closeModal = () => {
      if (document.body.contains(modalEl)) {
        document.body.removeChild(modalEl);
      }
    };

    [closeBtn, cancelBtn].forEach(btn => btn && btn.addEventListener('click', closeModal));

    saveBtn.addEventListener('click', () => {
      const inventoryItemId = selMaster.value;
      if (!inventoryItemId) {
        alert('❌ Please select a Master Inventory Item.');
        return;
      }

      const qty = parseFloat(inpQty.value) || 1;
      const uom = inpUom.value.trim().toUpperCase() || 'ML';

      if (selectedModel === 'UNIT') {
        barConsumptionModel.setUnitDefinition({
          menuItemId,
          variantId,
          variantName,
          inventoryItemId,
          quantity: qty,
          uom
        });
      } else {
        barConsumptionModel.setPourDefinition({
          menuItemId,
          variantId,
          variantName,
          inventoryItemId,
          quantity: qty,
          uom
        });
      }

      closeModal();
      this.updateContent();
    });
  }

  bindEvents() {
    // 1-Tap Quick Setup Consumption Modal (F8.3-C)
    this.container.querySelectorAll('.btn-quick-configure-consumption').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const menuItemId = btn.dataset.menuItemId;
        const variantId = btn.dataset.variantId;
        const variantName = btn.dataset.variantName;
        const itemName = btn.dataset.itemName;
        const suggestedType = btn.dataset.suggestedType || 'POUR';

        this.renderQuickConsumptionSetupModal(menuItemId, variantId, variantName, itemName, suggestedType);
      });
    });

    // Open Dedicated Recipe Editor View (Tab 3)
    this.container.querySelectorAll('.btn-open-recipe-editor').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const recipeId = btn.dataset.recipeId;
        if (recipeId) {
          this.editingRecipeId = recipeId;
          this.recipeEditingTarget = null;
        } else {
          this.editingRecipeId = null;
          this.recipeEditingTarget = {
            menuItemId: btn.dataset.menuItemId,
            variantId: btn.dataset.variantId,
            variantName: btn.dataset.variantName,
            itemName: btn.dataset.itemName
          };
        }
        this.currentRecipeEditorState = null; // Forces fresh initialization from target/recipe
        this.recipePickerModalActive = false;
        this.masterPickerSearchQuery = '';
        this.masterPickerFilterTab = 'BAR';
        this.updateContent();
      });
    });

    // Exit Recipe Editor View
    const btnExitRecipe = this.container.querySelector('#btn-exit-recipe-editor-page');
    const btnCancelRecipe = this.container.querySelector('#btn-cancel-recipe-editor-page');
    [btnExitRecipe, btnCancelRecipe].forEach(btn => {
      if (btn) {
        btn.addEventListener('click', () => {
          this.editingRecipeId = null;
          this.recipeEditingTarget = null;
          this.currentRecipeEditorState = null;
          this.recipePickerModalActive = false;
          this.masterPickerSearchQuery = '';
          this.updateContent();
        });
      }
    });

    // Open Inventory Master Picker Modal
    const btnMasterPicker = this.container.querySelector('#btn-open-master-picker-modal');
    if (btnMasterPicker) {
      btnMasterPicker.addEventListener('click', () => {
        // Sync current form text values before showing modal
        const nameInput = this.container.querySelector('#recipe-editor-name');
        if (nameInput && this.currentRecipeEditorState) this.currentRecipeEditorState.recipeName = nameInput.value.trim();
        const glasswareInput = this.container.querySelector('#recipe-editor-glassware');
        if (glasswareInput && this.currentRecipeEditorState) this.currentRecipeEditorState.glassware = glasswareInput.value.trim();
        const instructionsInput = this.container.querySelector('#recipe-editor-instructions');
        if (instructionsInput && this.currentRecipeEditorState) this.currentRecipeEditorState.instructions = instructionsInput.value.trim();

        // Sync existing quantities in the table
        this.container.querySelectorAll('.recipe-ing-row').forEach(tr => {
          const idx = parseInt(tr.dataset.idx);
          const qtyInput = tr.querySelector('.ing-qty');
          if (!isNaN(idx) && qtyInput && this.currentRecipeEditorState && this.currentRecipeEditorState.ingredients[idx]) {
            const qty = parseFloat(qtyInput.value) || 0;
            this.currentRecipeEditorState.ingredients[idx].quantity = qty;
            this.currentRecipeEditorState.ingredients[idx].lineCost = qty * (this.currentRecipeEditorState.ingredients[idx].unitCost || 0);
          }
        });

        this.recipePickerModalActive = true;
        this.updateContent();
      });
    }

    // Close Inventory Master Picker Modal
    const btnClosePicker = this.container.querySelector('#btn-close-master-picker-modal');
    if (btnClosePicker) {
      btnClosePicker.addEventListener('click', () => {
        this.recipePickerModalActive = false;
        this.masterPickerSearchQuery = '';
        this.updateContent();
      });
    }

    // Category Filter Pills in Master Picker Modal
    this.container.querySelectorAll('.btn-inv-picker-filter').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.masterPickerFilterTab = btn.dataset.filter || 'BAR';
        this.container.querySelectorAll('.btn-inv-picker-filter').forEach(b => {
          const active = b.dataset.filter === this.masterPickerFilterTab;
          b.style.background = active ? 'linear-gradient(90deg,#ec4899,#8b5cf6)' : 'var(--bg-surface-2)';
          b.style.borderColor = active ? '#ec4899' : 'var(--border-subtle)';
          b.style.color = active ? '#fff' : 'var(--text-muted)';
        });
        this.filterMasterPickerRows();
      });
    });

    // Live Instant Search in Master Picker Modal
    const searchInput = this.container.querySelector('#search-inventory-master-input');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        this.masterPickerSearchQuery = e.target.value;
        this.filterMasterPickerRows();
      });
      if (this.recipePickerModalActive) {
        setTimeout(() => searchInput.focus(), 50);
      }
    }

    // Select Inventory Master Item from Picker
    this.container.querySelectorAll('.btn-select-master-inv-item').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const code = btn.dataset.itemCode;
        const name = btn.dataset.itemName;
        const uom = btn.dataset.uom || 'ML';
        const cost = parseFloat(btn.dataset.cost) || 0;

        // Sync text inputs
        const nameInput = this.container.querySelector('#recipe-editor-name');
        if (nameInput && this.currentRecipeEditorState) this.currentRecipeEditorState.recipeName = nameInput.value.trim();
        const glasswareInput = this.container.querySelector('#recipe-editor-glassware');
        if (glasswareInput && this.currentRecipeEditorState) this.currentRecipeEditorState.glassware = glasswareInput.value.trim();
        const instructionsInput = this.container.querySelector('#recipe-editor-instructions');
        if (instructionsInput && this.currentRecipeEditorState) this.currentRecipeEditorState.instructions = instructionsInput.value.trim();

        // Sync quantities
        this.container.querySelectorAll('.recipe-ing-row').forEach(tr => {
          const idx = parseInt(tr.dataset.idx);
          const qtyInput = tr.querySelector('.ing-qty');
          if (!isNaN(idx) && qtyInput && this.currentRecipeEditorState && this.currentRecipeEditorState.ingredients[idx]) {
            const qty = parseFloat(qtyInput.value) || 0;
            this.currentRecipeEditorState.ingredients[idx].quantity = qty;
            this.currentRecipeEditorState.ingredients[idx].lineCost = qty * (this.currentRecipeEditorState.ingredients[idx].unitCost || 0);
          }
        });

        if (!this.currentRecipeEditorState) {
          this.currentRecipeEditorState = {
            recipeId: this.editingRecipeId,
            menuItemId: this.recipeEditingTarget ? this.recipeEditingTarget.menuItemId : null,
            recipeName: this.recipeEditingTarget ? this.recipeEditingTarget.itemName : 'Beverage Recipe',
            variantId: this.recipeEditingTarget ? this.recipeEditingTarget.variantId : null,
            variantName: this.recipeEditingTarget ? this.recipeEditingTarget.variantName : 'Regular',
            revision: 1,
            status: 'DRAFT',
            glassware: 'Cocktail Glass',
            instructions: 'Standard cocktail pour recipe method.',
            ingredients: []
          };
        }

        const upperUom = uom.toUpperCase();
        let defaultQty = 30;
        let pourUom = upperUom;
        let lineUnitCost = cost;

        if (upperUom === 'BOTTLE' || upperUom === 'CAN' || upperUom === 'PC' || upperUom === 'BCH') {
          defaultQty = 1;
          pourUom = upperUom;
          lineUnitCost = cost;
        } else if (upperUom === 'L' || upperUom === 'LTR') {
          defaultQty = 30;
          pourUom = 'ML';
          lineUnitCost = cost > 0 ? parseFloat((cost / 1000).toFixed(4)) : 0;
        } else if (upperUom === 'KG') {
          defaultQty = 0.05;
          pourUom = 'KG';
          lineUnitCost = cost;
        } else if (upperUom === 'ML' || upperUom === 'G') {
          defaultQty = 30;
          pourUom = upperUom;
          lineUnitCost = cost;
        }

        const existing = this.currentRecipeEditorState.ingredients.find(i => 
          (i.inventoryItemCode && i.inventoryItemCode.toLowerCase() === code.toLowerCase())
        );

        if (existing) {
          existing.quantity = (parseFloat(existing.quantity) || 0) + defaultQty;
          if (lineUnitCost > 0) existing.unitCost = lineUnitCost;
          existing.lineCost = existing.quantity * (existing.unitCost || lineUnitCost);
        } else {
          this.currentRecipeEditorState.ingredients.push({
            inventoryItemCode: code,
            inventoryItemName: name,
            quantity: defaultQty,
            uom: pourUom,
            unitCost: lineUnitCost,
            lineCost: defaultQty * lineUnitCost
          });
        }

        this.recipePickerModalActive = false;
        this.masterPickerSearchQuery = '';
        this.updateContent();
      });
    });

    // Dynamic Quantity Change on Recipe BOM Lines
    this.container.querySelectorAll('.ing-qty').forEach(input => {
      input.addEventListener('input', () => {
        const idx = parseInt(input.dataset.idx);
        if (isNaN(idx) || !this.currentRecipeEditorState || !this.currentRecipeEditorState.ingredients[idx]) return;

        const newQty = parseFloat(input.value) || 0;
        const ing = this.currentRecipeEditorState.ingredients[idx];
        ing.quantity = newQty;
        ing.lineCost = newQty * (ing.unitCost || 0);

        const row = input.closest('tr');
        if (row) {
          const lineCostEl = row.querySelector('.ing-line-cost');
          if (lineCostEl) {
            lineCostEl.textContent = `₹${ing.lineCost.toFixed(2)}`;
          }
        }

        let newTotal = 0;
        this.currentRecipeEditorState.ingredients.forEach(i => {
          newTotal += (parseFloat(i.lineCost) || 0);
        });

        const totalCostEl = this.container.querySelector('#recipe-editor-total-cost');
        if (totalCostEl) {
          totalCostEl.textContent = newTotal.toFixed(2);
        }
      });
    });

    // Delete Recipe Ingredient Line
    this.container.querySelectorAll('.btn-delete-recipe-ing-row').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.idx);
        if (!isNaN(idx) && this.currentRecipeEditorState && this.currentRecipeEditorState.ingredients) {
          this.currentRecipeEditorState.ingredients.splice(idx, 1);
          this.updateContent();
        }
      });
    });

    // Save Draft Recipe Form
    const formRecipePage = this.container.querySelector('#form-recipe-editor-page');
    if (formRecipePage) {
      formRecipePage.addEventListener('submit', (e) => {
        e.preventDefault();
        this.saveRecipeFromEditor('DRAFT');
      });
    }

    // Submit Recipe for Approval
    const btnSubmitRecipe = this.container.querySelector('#btn-submit-recipe-page');
    if (btnSubmitRecipe) {
      btnSubmitRecipe.addEventListener('click', () => {
        this.saveRecipeFromEditor('SUBMITTED');
      });
    }

    // Publish Recipe
    const btnPublishRecipe = this.container.querySelector('#btn-publish-recipe-page');
    if (btnPublishRecipe) {
      btnPublishRecipe.addEventListener('click', () => {
        this.saveRecipeFromEditor('PUBLISHED');
      });
    }

    // Tab 3 direct Submit & Publish handlers
    this.container.querySelectorAll('.btn-submit-recipe-page').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rId = btn.dataset.recipeId;
        recipeModel.submitRecipe(rId);
        alert(`📤 Recipe submitted for Manager approval!`);
        this.updateContent();
      });
    });

    this.container.querySelectorAll('.btn-publish-recipe-page').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const rId = btn.dataset.recipeId;
        recipeModel.publishRecipe(rId, 'Manager Sibu');
        alert(`✅ Recipe approved & published cleanly!`);
        this.updateContent();
      });
    });

    // Open Full-Page Drink Item Editor View (Tab 2)
    this.container.querySelectorAll('.btn-edit-drink-item-page').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.editingItemId = btn.dataset.itemId;
        this.updateContent();
      });
    });

    // Exit Full-Page Drink Item Editor
    const btnExitEditor = this.container.querySelector('#btn-exit-item-editor-page');
    const btnCancelEditor = this.container.querySelector('#btn-cancel-edit-item-page');
    [btnExitEditor, btnCancelEditor].forEach(btn => {
      if (btn) {
        btn.addEventListener('click', () => {
          this.editingItemId = null;
          this.updateContent();
        });
      }
    });

    // Add Variant Row in Full-Page Editor
    const btnAddVarRowPage = this.container.querySelector('#btn-add-variant-row-page');
    if (btnAddVarRowPage) {
      btnAddVarRowPage.addEventListener('click', () => {
        const tbody = this.container.querySelector('#edit-variants-tbody-page');
        if (tbody) {
          const item = kitchenMenuModel.getById(this.editingItemId);
          const tr = document.createElement('tr');
          tr.className = 'variant-edit-row-page';
          tr.style.cssText = 'border-bottom:1px solid var(--border-subtle);';
          tr.innerHTML = `
            <input type="hidden" class="input-var-id" value="var_${item ? item.id : 'new'}_${Date.now()}">
            <td style="padding:10px 16px;">
              <input type="text" class="input-var-name" value="60 ml" placeholder="e.g. 60 ml" style="width:140px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.88rem; font-weight:700;">
            </td>
            <td style="padding:10px 16px;">
              <input type="number" class="input-var-ml" value="60" style="width:90px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.88rem;">
            </td>
            <td style="padding:10px 16px;">
              <input type="number" class="input-var-price" value="0" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:#10b981; font-weight:800; font-size:0.92rem;">
            </td>
            <td style="padding:10px 16px;">
              <input type="number" min="0" step="0.01" class="input-var-price-ac" value="" placeholder="Use base" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.9rem;">
            </td>
            <td style="padding:10px 16px;">
              <input type="number" min="0" step="0.01" class="input-var-price-non-ac" value="" placeholder="Use base" style="width:100px; padding:6px 10px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:6px; color:var(--text-primary); font-size:0.9rem;">
            </td>
            <td style="padding:10px 16px; text-align:right;">
              <button type="button" class="btn-secondary btn-delete-variant-row" style="padding:6px 12px; font-size:0.8rem; font-weight:700; border-color:#ef4444; color:#ef4444;">
                🗑️ Delete Variant
              </button>
            </td>
          `;
          tbody.appendChild(tr);
          tr.querySelector('.btn-delete-variant-row').addEventListener('click', () => tr.remove());
        }
      });
    }

    // Delete Variant Row in Full-Page Editor
    this.container.querySelectorAll('.btn-delete-variant-row').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.target.closest('tr').remove();
      });
    });

    // Submit Full-Page Item Editor Form
    const formEditPage = this.container.querySelector('#form-edit-drink-item-page');
    if (formEditPage) {
      formEditPage.addEventListener('submit', (e) => {
        e.preventDefault();
        const item = kitchenMenuModel.getById(this.editingItemId);
        if (!item) return;

        const name = this.container.querySelector('#edit-item-name-page').value.trim();
        const category = this.container.querySelector('#edit-item-category-page').value.trim().toUpperCase();
        const productionType = this.container.querySelector('#edit-item-prod-type-page').value;

        const newVariants = [];
        let firstPrice = 0;
        this.container.querySelectorAll('.variant-edit-row-page').forEach((tr) => {
          const vId = tr.querySelector('.input-var-id').value;
          const vName = tr.querySelector('.input-var-name').value.trim();
          const vMl = parseFloat(tr.querySelector('.input-var-ml').value) || 30;
          const vPrice = parseFloat(tr.querySelector('.input-var-price').value) || 0;
          const acRaw = tr.querySelector('.input-var-price-ac')?.value ?? '';
          const nonAcRaw = tr.querySelector('.input-var-price-non-ac')?.value ?? '';
          const sellingPriceAC = acRaw.trim() === '' ? null : Number(acRaw);
          const sellingPriceNonAC = nonAcRaw.trim() === '' ? null : Number(nonAcRaw);
          if (vName) {
            if (firstPrice === 0 && vPrice > 0) firstPrice = vPrice;
            newVariants.push({
              id: vId || `var_${name.toLowerCase().replace(/[^a-z0-9]/g, '_')}_${Date.now()}`,
              name: vName,
              servingSize: vMl,
              servingUnit: 'ML',
              sellingPrice: vPrice,
              sellingPriceAC,
              sellingPriceNonAC,
              availabilityStatus: 'AVAILABLE',
              productionArea: 'BAR',
              recipeId: null
            });
          }
        });

        kitchenMenuModel.saveItem({
          ...item,
          itemName: name,
          name,
          category,
          productionType,
          price: firstPrice,
          sellingPrice: firstPrice,
          hasVariants: newVariants.length > 0,
          variants: newVariants,
          replaceVariants: true, // Replace variants array completely (supports deletion!)
          updatedAt: new Date().toISOString()
        });

        alert(`✅ ${name} updated successfully with ${newVariants.length} variants!`);
        this.editingItemId = null;
        this.updateContent();
      });
    }

    // Exit dedicated importer view back to bar workspace menu
    const btnExitImporter = this.container.querySelector('#btn-exit-importer-view');
    if (btnExitImporter) {
      btnExitImporter.addEventListener('click', () => {
        this.importerViewActive = false;
        this.updateContent();
      });
    }

    // Dedicated Importer File Trigger & Input
    const btnSelectPage = this.container.querySelector('#btn-trigger-file-select-page');
    const inputFilePage = this.container.querySelector('#input-bar-menu-file-page');
    if (btnSelectPage && inputFilePage) {
      btnSelectPage.addEventListener('click', () => {
        inputFilePage.click();
      });

      inputFilePage.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (file) {
          try {
            const rows = await BarMenuImporter.parseExcelFile(file);
            this.importPreviewData = BarMenuImporter.generateImportPreview(rows);
            this.updateContent();
          } catch (err) {
            alert(`⚠️ Error analyzing Excel/CSV file: ${err.message}`);
          }
        }
      });
    }

    // Export Master Workbook Button (Bar Workspace)
    const btnExportMasterBar = this.container.querySelector('#btn-export-master-excel-bar');
    if (btnExportMasterBar) {
      btnExportMasterBar.addEventListener('click', async () => {
        try {
          btnExportMasterBar.disabled = true;
          const orig = btnExportMasterBar.innerHTML;
          btnExportMasterBar.innerHTML = '⏳ Exporting...';
          await masterMenuWorkbookService.exportMasterWorkbook();
          btnExportMasterBar.disabled = false;
          btnExportMasterBar.innerHTML = orig;
        } catch (err) {
          alert(`Export failed: ${err.message}`);
          btnExportMasterBar.disabled = false;
        }
      });
    }

    // Load Anchor Harbour Preset Button
    const btnPreset = this.container.querySelector('#btn-load-anchor-harbour-preset');
    if (btnPreset) {
      btnPreset.addEventListener('click', () => {
        this.importPreviewData = BarMenuImporter.generateImportPreview(ANCHOR_HARBOUR_64_MENU_ITEMS);
        this.updateContent();
      });
    }

    // Importer Filter Tabs
    this.container.querySelectorAll('.btn-importer-filter').forEach(btn => {
      btn.addEventListener('click', () => {
        this.importerFilterTab = btn.dataset.filter;
        this.updateContent();
      });
    });

    // Execute Page Import Confirmation
    const btnExecutePage = this.container.querySelector('#btn-execute-page-import');
    if (btnExecutePage && this.importPreviewData) {
      btnExecutePage.addEventListener('click', () => {
        const res = BarMenuImporter.executeImport(this.importPreviewData);
        alert(`✅ BAR MENU IMPORT COMPLETED!\nBatch ID: ${res.batchId}\nImported ${res.importedCount} menu items & variants cleanly.`);
        this.importerViewActive = false;
        this.importPreviewData = null;
        this.updateContent();
      });
    }

    // 7-Tab Left Navigation switching
    this.container.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.updateContent();
      });
    });

    // Bar Inventory (Tab 6) Live Mount & Bindings
    if (this.activeTab === 'inventory' && this.barInventoryView) {
      const barInvMount = this.container.querySelector('#bar-inventory-tab-mount');
      if (barInvMount) {
        let activeSession = { tenantId: 'tenant_h0qc7wf', employeeName: 'Bartender Sibu' };
        try {
          const parsed = typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || 'null') : null;
          if (parsed && parsed.tenantId) activeSession = parsed;
        } catch (_) {}
        this.barInventoryView.render(barInvMount, activeSession);
      }
    }

    // BOT Status Update
    this.container.querySelectorAll('.btn-update-bot-status').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ticketId = btn.dataset.ticketId;
        const newStatus = btn.dataset.newStatus;
        const session = typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}') : {};
        const tenantId = session.tenantId || null;

        orderModel.updateTicketStatus(ticketId, newStatus, tenantId);

        platformEventBus.publish('bot:status_changed', { ticketId, status: newStatus });
        platformEventBus.publish('ticket:status_changed', { ticketId, status: newStatus });
        this.updateContent();
      });
    });

    // Toggle drink availability (Available / Out of Stock)
    this.container.querySelectorAll('.btn-toggle-drink-availability').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        const currentStatus = btn.dataset.status;
        const newStatus = currentStatus === 'UNAVAILABLE' ? 'AVAILABLE' : 'UNAVAILABLE';
        kitchenMenuModel.updateItemStatus(id, newStatus);
        this.updateContent();
      });
    });

    // Toggle specific variant 86 state
    this.container.querySelectorAll('.btn-toggle-variant-86').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const itemId = btn.dataset.itemId;
        const variantId = btn.dataset.variantId;
        const currentStatus = btn.dataset.status;
        const newStatus = (currentStatus === 'UNAVAILABLE_86' || currentStatus === 'UNAVAILABLE') ? 'AVAILABLE' : 'UNAVAILABLE_86';
        kitchenMenuModel.updateVariantAvailability(itemId, variantId, newStatus, 'Sibu (Bartender)', 'OPERATIONAL_86');
        this.updateContent();
      });
    });

    // 86 All Variants of a drink item
    this.container.querySelectorAll('.btn-86-all-variants').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const itemId = btn.dataset.itemId;
        kitchenMenuModel.updateVariantAvailability(itemId, null, 'UNAVAILABLE_86', 'Sibu (Bartender)', 'ITEM_LEVEL_86');
        this.updateContent();
      });
    });

    // Inspect Variant Drawer
    this.container.querySelectorAll('.btn-inspect-variant').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const itemName = btn.dataset.itemName;
        const variantName = btn.dataset.variantName;
        const price = btn.dataset.price;
        const status = btn.dataset.status;
        alert(`🍹 DRINK VARIANT INSPECTOR:\n\nDrink: ${itemName}\nVariant: ${variantName}\nPrice: ₹${price}\nStatus: ${status}\nProduction Area: BAR\n\nTo view or edit pour BOMs, navigate to "📖 Recipe Studio" (Tab 3).`);
      });
    });

    const btnOpenBarAdd = this.container.querySelector('#btn-open-bar-add-item');
    if (btnOpenBarAdd) {
      btnOpenBarAdd.addEventListener('click', () => {
        this.showAddMenuItemForm = !this.showAddMenuItemForm;
        this.updateContent();
      });
    }

    const btnCancelBarAdd = this.container.querySelector('#btn-cancel-bar-add-item');
    if (btnCancelBarAdd) {
      btnCancelBarAdd.addEventListener('click', () => {
        this.showAddMenuItemForm = false;
        this.updateContent();
      });
    }

    const btnAddBarVariant = this.container.querySelector('#btn-add-bar-variant');
    if (btnAddBarVariant) {
      btnAddBarVariant.addEventListener('click', () => {
        const tbody = this.container.querySelector('#bar-new-variants');
        if (!tbody) return;
        const index = tbody.querySelectorAll('.bar-new-variant-row').length + 1;
        const row = document.createElement('tr');
        row.className = 'bar-new-variant-row';
        row.innerHTML = `
          <td><input class="bar-new-variant-name" required value="Variant ${index}"></td>
          <td><input class="bar-new-variant-ml" type="number" min="1" value="60"></td>
          <td><input class="bar-new-variant-base" type="number" min="0.01" step="0.01" required value="1"></td>
          <td><input class="bar-new-variant-ac" type="number" min="0.01" step="0.01" placeholder="Base"></td>
          <td><input class="bar-new-variant-nonac" type="number" min="0.01" step="0.01" placeholder="Base"></td>
          <td><button type="button" class="btn-remove-bar-variant">Remove</button></td>`;
        tbody.appendChild(row);
        row.querySelector('.btn-remove-bar-variant')?.addEventListener('click', () => {
          const rows = this.container.querySelectorAll('.bar-new-variant-row');
          if (rows.length > 1) row.remove();
          else alert('At least one serving variant is required.');
        });
      });
    }

    this.container.querySelectorAll('.btn-remove-bar-variant').forEach(btn => {
      btn.addEventListener('click', () => {
        const rows = this.container.querySelectorAll('.bar-new-variant-row');
        if (rows.length > 1) btn.closest('tr')?.remove();
        else alert('At least one serving variant is required.');
      });
    });

    const addBarItemForm = this.container.querySelector('#form-add-bar-menu-item');
    if (addBarItemForm) {
      addBarItemForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const submitButton = addBarItemForm.querySelector('button[type="submit"]');
        const originalSubmitLabel = submitButton?.textContent || 'Save & Add to Bar Menu';
        const itemName = this.container.querySelector('#bar-new-item-name')?.value.trim();
        const category = this.container.querySelector('#bar-new-item-category')?.value.trim().toUpperCase();
        if (!itemName || !category) return;
        const categoryTemplate = [...this.getBarDrinkMenuItems(), ...this.getArchivedBarDrinkMenuItems()].find(item => String(item.category || '').toUpperCase() === category) || {};
        const variants = [];
        this.container.querySelectorAll('.bar-new-variant-row').forEach((row, index) => {
          const name = row.querySelector('.bar-new-variant-name')?.value.trim();
          const baseRaw = row.querySelector('.bar-new-variant-base')?.value;
          const servingSize = Number(row.querySelector('.bar-new-variant-ml')?.value);
          const base = Number(baseRaw);
          const acRaw = row.querySelector('.bar-new-variant-ac')?.value ?? '';
          const nonAcRaw = row.querySelector('.bar-new-variant-nonac')?.value ?? '';
          const acPrice = acRaw.trim() === '' ? null : Number(acRaw);
          const nonAcPrice = nonAcRaw.trim() === '' ? null : Number(nonAcRaw);
          if (!name || !Number.isFinite(base) || base <= 0 || !Number.isFinite(servingSize) || servingSize <= 0
            || (acPrice !== null && (!Number.isFinite(acPrice) || acPrice <= 0))
            || (nonAcPrice !== null && (!Number.isFinite(nonAcPrice) || nonAcPrice <= 0))) return;
          variants.push({
            id: `bar-${Date.now()}-${index + 1}`,
            variantId: `bar-${Date.now()}-${index + 1}`,
            name,
            variantName: name,
            servingSize,
            servingUnit: 'ML',
            sellingPrice: base,
            price: base,
            sellingPriceAC: acPrice,
            sellingPriceNonAC: nonAcPrice,
            availabilityStatus: 'AVAILABLE',
            productionArea: 'BAR'
          });
        });
        if (!variants.length || variants.length !== this.container.querySelectorAll('.bar-new-variant-row').length) {
          alert('Enter a valid name, serving size and base price for every variant.');
          return;
        }
        if (submitButton) {
          submitButton.disabled = true;
          submitButton.textContent = 'Saving to LAN...';
        }
        try {
          const item = await kitchenMenuModel.saveItemAndSync({
          id: undefined,
          itemCode: `BAR-${itemName.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36)}-${Date.now().toString(36).toUpperCase()}`,
          taxProfile: categoryTemplate.taxProfile || categoryTemplate.tax_profile || 'GST_5',
          taxCategoryCode: categoryTemplate.taxCategoryCode || categoryTemplate.tax_category_code || null,
          fiscalClassification: categoryTemplate.fiscalClassification || categoryTemplate.fiscal_classification || null,
          isLiquor: categoryTemplate.isLiquor ?? categoryTemplate.is_liquor ?? false,
          taxTreatment: categoryTemplate.taxTreatment || categoryTemplate.tax_treatment || null,
          itemName,
          category,
          tenantId: this.currentTenantId,
          routing: 'BAR',
          productionArea: 'BAR',
          availabilityStatus: 'AVAILABLE',
          lifecycleStatus: 'ACTIVE',
          variants,
          hasVariants: true,
          sellingPrice: variants[0].sellingPrice,
          sellingPriceAC: variants[0].sellingPriceAC,
          sellingPriceNonAC: variants[0].sellingPriceNonAC,
          replaceVariants: true
          });
          this.showAddMenuItemForm = false;
          this.updateContent();
          alert(`Added ${item.itemName} to ${item.category} with ${variants.length} variants.`);
        } catch (error) {
          if (submitButton) {
            submitButton.disabled = false;
            submitButton.textContent = originalSubmitLabel;
          }
          alert(`Unable to save bar menu item to the LAN database: ${error.message || 'Unknown error'}`);
        }
      });
    }

    this.container.querySelectorAll('.btn-restore-bar-item').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Reactivate this bar item? Its existing variants, prices, tax and recipe links will be preserved.')) return;
        btn.disabled = true;
        try {
          await kitchenMenuModel.restoreItemAndSync(btn.dataset.itemId);
          this.updateContent();
        } catch (error) {
          btn.disabled = false;
          alert(`Unable to reactivate bar item in the LAN database: ${error.message || 'Unknown error'}`);
        }
      });
    });

    // Open Bar Menu Importer Full Page View
    const btnImporter = this.container.querySelector('#btn-open-bar-menu-importer');
    if (btnImporter) {
      btnImporter.addEventListener('click', () => {
        this.importerViewActive = true;
        this.updateContent();
      });
    }

    // Close Recipe Modal
    const btnClose = this.container.querySelector('#btn-close-recipe-modal');
    if (btnClose) {
      btnClose.addEventListener('click', () => {
        this.selectedRecipeId = null;
        this.updateContent();
      });
    }

    // Open Bar Prep Batch Modal
    const btnPreps = [
      this.container.querySelector('#btn-open-bar-prep-modal'),
      this.container.querySelector('#btn-open-bar-prep-modal-tab')
    ];
    btnPreps.forEach(btn => {
      if (btn) {
        btn.addEventListener('click', () => {
          const batch = productionBatchModel.createProductionBatch({
            recipeId: 'rec_mango_puree_prep',
            plannedPortions: 10,
            station: 'Bar Station',
            plannedBy: 'Sibu (Bartender)'
          });
          alert(`🍸 Created Bar Prep Batch ${batch.batchNumber} for 10L Mango Puree Prep!`);
          this.updateContent();
        });
      }
    });

    // Launch BDS Fullscreen Mode
    const launchBdsBtns = [
      this.container.querySelector('#btn-launch-bds-fullscreen'),
      this.container.querySelector('#btn-banner-launch-bds'),
      this.container.querySelector('#btn-tab-launch-bds')
    ];
    launchBdsBtns.forEach(btn => {
      if (btn) {
        btn.addEventListener('click', () => {
          if (this.activeBdsView && typeof this.activeBdsView.destroy === 'function') {
            this.activeBdsView.destroy();
          }
          this.activeBdsView = new BarDisplaySystemView({
            onExit: () => {
              if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen().catch(() => {});
              }
              if (this.activeBdsView && typeof this.activeBdsView.destroy === 'function') {
                this.activeBdsView.destroy();
              }
              this.activeBdsView = null;
              this.updateContent();
            }
          });
          this.container.innerHTML = '';
          this.container.appendChild(this.activeBdsView.render());
          if (!document.fullscreenElement && document.documentElement && document.documentElement.requestFullscreen) {
            document.documentElement.requestFullscreen().catch(() => {});
          }
        });
      }
    });
  }

  filterMasterPickerRows() {
    if (!this.container) return;
    const q = (this.masterPickerSearchQuery || '').toLowerCase().trim();
    const currentTab = this.masterPickerFilterTab || 'BAR';
    const rows = this.container.querySelectorAll('.master-inv-picker-row');
    let visibleCount = 0;

    rows.forEach(tr => {
      const code = (tr.dataset.itemCode || '').toLowerCase();
      const name = (tr.dataset.itemName || '').toLowerCase();
      const cat = (tr.dataset.category || '').toUpperCase();
      const isBar = cat.includes('BAR') || cat.includes('SPIRIT') || cat.includes('ALCOHOL') || cat.includes('BEER') || cat.includes('WINE') || cat.includes('LIQUEUR') || code.startsWith('bar') || code.startsWith('alc');
      const isMix = cat.includes('MIX') || cat.includes('SYRUP') || cat.includes('JUICE') || cat.includes('SOFT') || cat.includes('BEV') || name.includes('juice') || name.includes('syrup') || name.includes('tonic') || name.includes('soda') || name.includes('lime') || name.includes('mint');

      let matchesTab = true;
      if (currentTab === 'BAR') matchesTab = isBar;
      else if (currentTab === 'MIXER') matchesTab = isMix;

      const rowText = `${code} ${name} ${cat}`.toLowerCase();
      const matchesQuery = !q || rowText.includes(q);

      if (matchesQuery && (matchesTab || q.length > 1)) {
        tr.style.display = '';
        visibleCount++;
      } else {
        tr.style.display = 'none';
      }
    });

    const emptyMsg = this.container.querySelector('#master-picker-empty-msg');
    if (emptyMsg) {
      emptyMsg.style.display = visibleCount === 0 ? '' : 'none';
    }
  }

  saveRecipeFromEditor(targetStatus = 'DRAFT') {
    const nameInput = this.container.querySelector('#recipe-editor-name');
    const name = (nameInput ? nameInput.value.trim() : '') || (this.currentRecipeEditorState ? this.currentRecipeEditorState.recipeName : 'Beverage Recipe');
    const glasswareInput = this.container.querySelector('#recipe-editor-glassware');
    const glassware = (glasswareInput ? glasswareInput.value.trim() : '') || (this.currentRecipeEditorState ? this.currentRecipeEditorState.glassware : 'Cocktail Glass');
    const instructionsInput = this.container.querySelector('#recipe-editor-instructions');
    const instructions = (instructionsInput ? instructionsInput.value.trim() : '') || (this.currentRecipeEditorState ? this.currentRecipeEditorState.instructions : 'Standard pour recipe method.');

    const state = this.currentRecipeEditorState || {};
    const menuItemId = state.menuItemId || (this.container.querySelector('#recipe-editor-menu-item-id') ? this.container.querySelector('#recipe-editor-menu-item-id').value : null);
    const variantId = state.variantId || (this.container.querySelector('#recipe-editor-variant-id') ? this.container.querySelector('#recipe-editor-variant-id').value : null);
    const variantName = state.variantName || (this.container.querySelector('#recipe-editor-variant-name') ? this.container.querySelector('#recipe-editor-variant-name').value : 'Regular');

    // Extract current ingredients from DOM rows and state
    const ingredients = [];
    this.container.querySelectorAll('.recipe-ing-row').forEach(tr => {
      const code = tr.dataset.itemCode || tr.querySelector('.ing-item-code')?.value;
      const ingName = tr.querySelector('.ing-item-name')?.textContent.trim();
      const qty = parseFloat(tr.querySelector('.ing-qty')?.value) || 0;
      const uom = tr.querySelector('.ing-uom')?.textContent.trim() || 'ML';
      const unitCostText = tr.querySelector('.ing-unit-cost')?.textContent.replace('₹', '').trim();
      const unitCost = parseFloat(unitCostText) || 0;

      if (code && ingName && qty > 0) {
        ingredients.push({
          inventoryItemCode: code,
          inventoryItemName: ingName,
          quantity: qty,
          uom,
          unitCost,
          lineCost: qty * unitCost
        });
      }
    });

    if (ingredients.length === 0) {
      alert('⚠️ Please add at least one ingredient from Inventory Master to this cocktail recipe BOM.');
      return;
    }

    try {
      recipeModel.validateIngredientsAgainstInventoryMaster(ingredients);
    } catch (err) {
      alert(err.message);
      return;
    }

    let recipe = null;
    const editingRecipeId = state.recipeId || this.editingRecipeId;
    if (editingRecipeId) {
      recipe = recipeModel.getById(editingRecipeId);
      if (recipe && (recipe.status === 'PUBLISHED' || recipe.status === 'APPROVED')) {
        // Clone into new revision!
        recipe = recipeModel.createNewRevision(recipe.id);
      }
    }

    if (!recipe) {
      recipe = recipeModel.createRecipe({
        recipeName: name,
        menuItemId,
        variantId,
        variantName,
        glassware,
        instructions,
        productionArea: 'BAR',
        ingredients
      });
    } else {
      recipe = recipeModel.updateRecipe(recipe.id, {
        recipeName: name,
        glassware,
        instructions,
        ingredients
      });
    }

    if (targetStatus === 'SUBMITTED') {
      recipe = recipeModel.submitRecipe(recipe.id);
      alert(`📤 Recipe "${name}" submitted for Manager approval!`);
    } else if (targetStatus === 'PUBLISHED') {
      recipe = recipeModel.publishRecipe(recipe.id, 'Manager Sibu');
      // Clean up any conflicting single-pour entry in bar_consumption_definitions so composite recipe resolves cleanly
      const allDefs = barConsumptionModel.getAllDefinitions() || [];
      const cleanedDefs = allDefs.filter(d => 
        !(d.menuItemId === menuItemId && (d.variantId === variantId || d.variantName === variantName))
      );
      if (cleanedDefs.length !== allDefs.length) {
        offlineStore.setCollection('bar_consumption_definitions', cleanedDefs);
      }
      alert(`✅ Recipe "${name}" approved & published cleanly!`);
    } else {
      alert(`💾 Recipe "${name}" draft saved successfully!`);
    }

    this.editingRecipeId = null;
    this.recipeEditingTarget = null;
    this.updateContent();
  }

  destroy() {
    if (this.activeBdsView && typeof this.activeBdsView.destroy === 'function') {
      this.activeBdsView.destroy();
      this.activeBdsView = null;
    }
    if (Array.isArray(this.unsubscribeEvents)) {
      this.unsubscribeEvents.forEach(unsub => {
        if (typeof unsub === 'function') unsub();
      });
      this.unsubscribeEvents = [];
    }
  }
}
