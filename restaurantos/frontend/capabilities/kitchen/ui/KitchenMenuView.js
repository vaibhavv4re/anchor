/**
 * Capability 1.3 - Kitchen & Chef Workspace: Tab 2 - 🍽 Menu UI
 * Complete Menu Management View implementing:
 * 1. 📊 Dashboard (Summary KPIs)
 * 2. 📖 Menu Catalog (Search, Category/Dietary Filters, Data Table)
 * 3. 📥 Import Menu (CSV/Excel upload, Validation, Preview + Actual Menu Loader)
 * 4. ➕ Add / Edit Item (Modal Form)
 * 5. ⚡ Availability (1-Tap Service Line Control)
 * 6. 🔗 Recipe Status (K-03 Recipe Linkage Preparation)
 */

import { kitchenMenuModel } from '../../../../../businessos/platform/kitchen/kitchenMenuModel.js';
import { masterMenuWorkbookService } from '../../../../../businessos/platform/kitchen/masterMenuWorkbookService.js';
import { menuReviewStore } from '../../../../../businessos/platform/kitchen/menuReviewStore.js';

function escapeMenuHtml(value) {
  return String(value ?? '').replace(/[&<>\"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;'
  })[char]);
}

export class KitchenMenuView {
  constructor(deps = {}) {
    this.container = null;
    this.activeTab = 'catalog'; // default tab inside Menu view
    // Accept full opts object (dataGateway, authEngine, etc.) or legacy { onNavigate }
    this.dataGateway = deps.dataGateway || (typeof window !== 'undefined' && window.__APP__?.platform?.dataGateway) || null;
    this.onNavigate = deps.onNavigate || (() => {});
    this._session = null; // set at render time
    this._catchPricingListenerContainer = null;

    // Filters for Catalog tab (strictly Kitchen Food domain)
    this.filters = {
      searchQuery: '',
      category: 'ALL',
      dietaryType: 'ALL',
      availabilityStatus: 'ALL',
      showArchived: false,
      domain: 'KITCHEN'
    };

    // Modal state for Add/Edit
    this.editingItem = null;

    // File Import state
    this.importPreviewRows = [];
    this.importErrors = [];
    this.importFileName = '';
    this.workbookAnalysis = null;
  }

  /**
   * Primary render entry point — matches app.js calling convention:
   *   const view = new KitchenMenuView(opts);
   *   view.render(mount, session);       ← mount to DOM element, session from AuthEngine
   *
   * Also supports legacy no-arg form for standalone use:
   *   mount.appendChild(view.render());  ← returns self-contained div
   */
  render(mount, session) {
    if (session) this._session = session;

    if (mount && mount.nodeType === Node.ELEMENT_NODE) {
      // Called by app.js: render directly into the supplied mount element
      this.container = mount;
      this.container.className = 'kitchen-menu-container animate-fade-in';
      this.updateContent();
      return this.container;
    }

    // Legacy: create own container and return it
    this.container = document.createElement('div');
    this.container.className = 'kitchen-menu-container animate-fade-in';
    this.updateContent();
    return this.container;
  }

  updateContent() {
    // Prefer session passed at render() time; fall back to sessionStorage for legacy callers
    const session = this._session || JSON.parse(sessionStorage.getItem('ros_session') || '{}');
    const tenantId = session.tenantId || null;

    const stats = kitchenMenuModel.getStats(tenantId, { domain: 'KITCHEN' });
    const linkageStats = kitchenMenuModel.getRecipeLinkageStats(tenantId, { domain: 'KITCHEN' });
    const reviewSession = menuReviewStore.getSession();
    const reviewActive = Boolean(reviewSession?.active && (!tenantId || reviewSession.tenantId === tenantId));
    const syncManifest = menuReviewStore.getManifest();

    this.container.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        ${reviewActive ? `
          <div class="card" style="padding:var(--space-md); border:2px solid var(--status-warning); background:var(--bg-surface-1);">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
              <div><strong>🧪 MENU REVIEW MODE ACTIVE — LOCAL ONLY</strong><div style="font-size:0.82rem; color:var(--text-muted); margin-top:4px;">Kitchen and Bar menu edits, variants and recipes are staged in this browser. Supabase is not updated until you explicitly sync.</div></div>
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button class="btn-primary" id="btn-menu-review-sync">☁️ Sync Approved Menu to Supabase</button>
                ${syncManifest ? `<button class="btn-secondary" id="btn-menu-review-retry">↻ Retry Failed Items</button>` : ''}
                <button class="btn-secondary" id="btn-menu-review-discard">Discard Local Review</button>
              </div>
            </div>
            ${syncManifest ? `<div style="font-size:0.8rem; margin-top:8px;">Last sync: ${syncManifest.operations.filter(o => o.status === 'SYNCED').length} synced · ${syncManifest.operations.filter(o => o.status === 'FAILED').length} failed · ${syncManifest.operations.filter(o => o.status !== 'SYNCED' && o.status !== 'FAILED').length} pending</div>` : ''}
          </div>
        ` : ''}
        <!-- Top Menu Header -->
        <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg); border:1px solid var(--border-subtle);">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:var(--space-md);">
            <div>
              <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase; letter-spacing:0.05em;">👨‍🍳 CHEF WORKSPACE — TAB 2</div>
              <h2 style="font-size:1.6rem; margin-top:2px;">🍽 Menu Management & Catalog</h2>
              <p style="color:var(--text-muted); font-size:0.875rem; margin-top:2px;">
                Manage restaurant dishes, prices, categories, operational availability, and bulk imports.
              </p>
            </div>

            <div style="display:flex; gap:var(--space-sm); align-items:center;">
              <button class="btn-secondary btn-export-master-excel" style="display:flex; align-items:center; gap:6px; font-weight:600;">
                📤 Export Master Excel (.xlsx)
              </button>
              <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'import' ? 'active' : ''}" data-tab="import">
                📥 Import Menu
              </button>
              <button class="btn-primary btn-open-add-modal">
                ➕ Add New Dish
              </button>
            </div>
          </div>

          <!-- Secondary Sub-Navigation Tabs Bar -->
          <div style="display:flex; gap:var(--space-xs); margin-top:var(--space-md); border-top:1px solid var(--border-subtle); padding-top:var(--space-md); overflow-x:auto;">
            <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'catalog' ? 'active' : ''}" data-tab="catalog" style="padding:6px 14px; font-size:0.875rem;">
              📖 Menu Catalog (${stats.totalItems})
            </button>
            <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'dashboard' ? 'active' : ''}" data-tab="dashboard" style="padding:6px 14px; font-size:0.875rem;">
              📊 Dashboard
            </button>
            <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'availability' ? 'active' : ''}" data-tab="availability" style="padding:6px 14px; font-size:0.875rem;">
              ⚡ Availability (${stats.soldOutItems + stats.pausedItems} Alert)
            </button>
            <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'import' ? 'active' : ''}" data-tab="import" style="padding:6px 14px; font-size:0.875rem;">
              📥 Import Menu
            </button>
            <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'catch-pricing' ? 'active' : ''}" data-tab="catch-pricing" style="padding:6px 14px; font-size:0.875rem;">
              ₹ Catch Pricing (5)
            </button>
            <button class="btn-secondary btn-tab-trigger ${this.activeTab === 'recipe-status' ? 'active' : ''}" data-tab="recipe-status" style="padding:6px 14px; font-size:0.875rem;">
              🔗 Recipe Status (${linkageStats.missingCount} Unlinked)
            </button>
          </div>
        </div>

        <!-- Dynamic Body Area based on activeTab -->
        <div id="menu-tab-content">
          ${this.renderTabBody(tenantId, stats, linkageStats)}
        </div>
      </div>

      <!-- Add / Edit Dish Modal Mount Container -->
      <div id="dish-modal-container"></div>
    `;

    this.bindEvents(tenantId);
  }

  renderTabBody(tenantId, stats, linkageStats) {
    switch (this.activeTab) {
      case 'dashboard':
        return this.renderDashboardTab(stats, linkageStats);
      case 'availability':
        return this.renderAvailabilityTab(tenantId);
      case 'import':
        return this.renderImportTab(tenantId);
      case 'catch-pricing':
        return this.renderCatchPricingTab(tenantId);
      case 'recipe-status':
        return this.renderRecipeStatusTab(linkageStats, tenantId);
      case 'edit_dish':
        return this.renderDishEditorTab(tenantId);
      case 'catalog':
      default:
        return this.renderCatalogTab(tenantId, stats);
    }
  }

  // 1. 📊 MENU DASHBOARD TAB
  renderDashboardTab(stats, linkageStats) {
    return `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        <div class="grid grid-cols-5 gap-md">
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">TOTAL ITEMS</div>
            <div style="font-size:2rem; font-weight:800; color:var(--text-main); margin:4px 0;">${stats.totalItems}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">${stats.categories.length} categories</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">ACTIVE IN MENU</div>
            <div style="font-size:2rem; font-weight:800; color:var(--status-success); margin:4px 0;">${stats.activeItems}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">Ready for order</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">SOLD OUT</div>
            <div style="font-size:2rem; font-weight:800; color:var(--status-danger); margin:4px 0;">${stats.soldOutItems}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">Line out of stock</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">PAUSED</div>
            <div style="font-size:2rem; font-weight:800; color:var(--status-warning); margin:4px 0;">${stats.pausedItems}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">Temporarily held</div>
          </div>
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); text-align:center;">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700;">WITHOUT RECIPE</div>
            <div style="font-size:2rem; font-weight:800; color:var(--accent-primary); margin:4px 0;">${stats.withoutRecipeItems}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">Needs K-03 BOM</div>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-lg">
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg);">
            <h3 style="font-size:1.1rem; margin-bottom:var(--space-md);">🏷 Categories Breakdown</h3>
            <div style="display:flex; flex-direction:column; gap:8px;">
              ${stats.categories.length ? stats.categories.map(cat => `
                <div style="padding:10px; background:var(--bg-surface-2); border-radius:6px; display:flex; justify-content:space-between; align-items:center;">
                  <span style="font-weight:600;">${cat}</span>
                  <span class="badge badge-info">${kitchenMenuModel.getAll(tenantId, { category: cat, domain: 'KITCHEN' }).length} items</span>
                </div>
              `).join('') : '<div style="color:var(--text-muted);">No categories available. Load or import menu items.</div>'}
            </div>
          </div>

          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg);">
            <h3 style="font-size:1.1rem; margin-bottom:var(--space-md);">🔗 K-03 Recipe Readiness</h3>
            <div style="padding:20px; background:var(--bg-surface-2); border-radius:8px; text-align:center;">
              <div style="font-size:2.5rem; font-weight:800; color:var(--accent-primary);">${linkageStats.linkedCount} / ${linkageStats.total}</div>
              <div style="font-weight:600; margin-top:4px;">Menu Dishes Linked to BOM Recipes</div>
              <p style="font-size:0.85rem; color:var(--text-muted); margin-top:6px;">
                Recipe definitions, ingredients, and yield calculations will be defined in Tab 3 (Recipes & BOM).
              </p>
              <button class="btn-secondary btn-tab-trigger" data-tab="recipe-status" style="margin-top:12px;">
                View Recipe Linkage Status →
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 2. 📖 MENU CATALOG TAB
  renderCatalogTab(tenantId, stats) {
    const items = kitchenMenuModel.getAll(tenantId, this.filters);
    const categories = stats.categories;

    const catalogRows = items.length > 0 ? items.map(item => {
      const dietBadge = item.dietaryType === 'VEG' ? 'badge-success' : (item.dietaryType === 'NON_VEG' ? 'badge-danger' : 'badge-warning');
      const recipeBadge = item.recipeId ? `<span class="badge badge-success">✓ Linked</span>` : `<span class="badge badge-warning">Unlinked</span>`;
      return `
        <tr>
          <td>
            <div style="font-weight:600;">${escapeMenuHtml(item.itemName)}</div>
            ${item.description ? `<div style="font-size:0.8rem; color:var(--text-muted); margin-top:2px;">${escapeMenuHtml(item.description)}</div>` : ''}
            <div style="font-size:0.75rem; color:var(--text-muted);">${escapeMenuHtml(item.itemCode)}</div>
          </td>
          <td><span class="badge badge-info">${item.category}</span></td>
          <td><span class="badge ${dietBadge}">${item.dietaryType}</span></td>
          <td style="font-weight:700;">₹${item.sellingPrice}</td>
          <td style="font-size:0.85rem; color:var(--text-muted);">${item.portionSize || '1 Portion'}</td>
          <td>
            <select class="sel-item-status" data-id="${item.id}" style="font-size:0.75rem; padding:2px 6px;">
              <option value="AVAILABLE" ${item.availabilityStatus === 'AVAILABLE' ? 'selected' : ''}>🟢 AVAILABLE</option>
              <option value="PAUSED" ${item.availabilityStatus === 'PAUSED' ? 'selected' : ''}>🟡 PAUSED</option>
              <option value="SOLD_OUT" ${item.availabilityStatus === 'SOLD_OUT' ? 'selected' : ''}>🔴 SOLD OUT</option>
            </select>
          </td>
          <td>
            ${recipeBadge}
          </td>
          <td>
            <div style="display:flex; gap:6px;">
              <button class="btn-secondary btn-edit-dish" data-id="${item.id}" style="padding:4px 8px; font-size:0.75rem;">Edit</button>
              <button class="btn-secondary btn-archive-dish" data-id="${item.id}" style="padding:4px 8px; font-size:0.75rem; color:var(--status-danger);">Archive</button>
            </div>
          </td>
        </tr>
      `;
    }).join('') : `
      <tr>
        <td colspan="8" style="text-align:center; padding:40px; color:var(--text-muted);">
          <div style="font-size:1.5rem; margin-bottom:8px;">🍽 No Menu Items Found</div>
          <div>No dishes match the selected filter criteria or no items have been imported yet.</div>
          <button class="btn-primary btn-tab-trigger" data-tab="import" style="margin-top:12px;">
            📥 Import Menu Dataset Now
          </button>
        </td>
      </tr>
    `;

    return `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        <!-- Filter Controls Bar -->
        <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md);">
          <div class="grid grid-cols-4 gap-md" style="align-items:center;">
            <div>
              <label style="display:block; font-size:0.75rem; color:var(--text-muted); margin-bottom:2px;">SEARCH DISHES</label>
              <input type="text" id="inp-catalog-search" value="${this.filters.searchQuery}" placeholder="Search name or code..." style="width:100%;">
            </div>
            <div>
              <label style="display:block; font-size:0.75rem; color:var(--text-muted); margin-bottom:2px;">CATEGORY</label>
              <select id="sel-catalog-category" style="width:100%;">
                <option value="ALL">All Categories (${stats.categories.length})</option>
                ${categories.map(c => `<option value="${c}" ${this.filters.category === c ? 'selected' : ''}>${c}</option>`).join('')}
              </select>
            </div>
            <div>
              <label style="display:block; font-size:0.75rem; color:var(--text-muted); margin-bottom:2px;">DIETARY TYPE</label>
              <select id="sel-catalog-dietary" style="width:100%;">
                <option value="ALL" ${this.filters.dietaryType === 'ALL' ? 'selected' : ''}>All Types</option>
                <option value="VEG" ${this.filters.dietaryType === 'VEG' ? 'selected' : ''}>🟢 VEG</option>
                <option value="NON_VEG" ${this.filters.dietaryType === 'NON_VEG' ? 'selected' : ''}>🔴 NON-VEG</option>
                <option value="EGG" ${this.filters.dietaryType === 'EGG' ? 'selected' : ''}>🟡 EGG</option>
                <option value="VEGAN" ${this.filters.dietaryType === 'VEGAN' ? 'selected' : ''}>🌱 VEGAN</option>
              </select>
            </div>
            <div>
              <label style="display:block; font-size:0.75rem; color:var(--text-muted); margin-bottom:2px;">AVAILABILITY</label>
              <select id="sel-catalog-availability" style="width:100%;">
                <option value="ALL" ${this.filters.availabilityStatus === 'ALL' ? 'selected' : ''}>All Statuses</option>
                <option value="AVAILABLE" ${this.filters.availabilityStatus === 'AVAILABLE' ? 'selected' : ''}>🟢 AVAILABLE</option>
                <option value="PAUSED" ${this.filters.availabilityStatus === 'PAUSED' ? 'selected' : ''}>🟡 PAUSED</option>
                <option value="SOLD_OUT" ${this.filters.availabilityStatus === 'SOLD_OUT' ? 'selected' : ''}>🔴 SOLD OUT</option>
              </select>
            </div>
          </div>
        </div>

        <!-- Catalog Items Data Table -->
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Dish Code & Name</th>
                <th>Category</th>
                <th>Dietary</th>
                <th>Price</th>
                <th>Portion</th>
                <th>Status</th>
                <th>Recipe Link</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${catalogRows}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  // 3. 📥 IMPORT MENU TAB
  renderImportTab(tenantId) {
    if (this.workbookAnalysis) {
      const a = this.workbookAnalysis;
      const k = a.kpis;
      const d = a.diff;
      const v = a.validation;

      return `
        <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:var(--space-lg);">
          <!-- Top Status Banner -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg); border-left:4px solid ${a.valid ? 'var(--status-success)' : 'var(--status-danger)'};">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
              <div>
                <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">PRE-IMPORT WORKBOOK ANALYSIS</div>
                <h3 style="font-size:1.4rem; margin-top:2px;">
                  ${a.valid ? '🟢 Master Workbook Validated & Ready to Commit' : '🔴 Validation Errors Found'}
                </h3>
                <div style="font-size:0.875rem; color:var(--text-muted); margin-top:2px;">
                  File: <code>${this.importFileName}</code> • ${k.totalCategories} Categories, ${k.foodTotal} Food Dishes, ${k.barTotal} Bar Drinks, ${a.parsedPayload.recipesGrouped.length} Recipes.
                </div>
              </div>
              <div style="display:flex; gap:10px; flex-wrap:wrap;">
                <button class="btn-secondary btn-export-preimport-snapshot" style="padding:10px 16px; font-weight:600;">
                  📥 Download Current Full Menu Snapshot
                </button>
                <button class="btn-secondary btn-cancel-workbook-import" style="padding:10px 18px; font-weight:600;">
                  ✕ Cancel / Re-upload
                </button>
                <button class="btn-primary btn-commit-workbook-import" ${!a.valid ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : ''} style="padding:10px 22px; font-weight:700; background:var(--status-success);">
                  🧪 Apply to Local Menu Only
                </button>
              </div>
            </div>
          </div>

          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); border:1px solid var(--border-subtle);">
            <div style="font-weight:700; margin-bottom:4px;">📋 Manual verification workbook</div>
            <p style="font-size:0.85rem; color:var(--text-muted); margin:0;">Download the current live menu snapshot before importing. It contains all active food and bar items, one row per variant, parent and variant AC / Non-AC prices, and the associated recipe and inventory references. Review it in Excel alongside the proposed import.</p>
          </div>

          <!-- KPI Summary Strip -->
          <div class="grid grid-cols-4 gap-md">
            <div class="card" style="background:var(--bg-surface-1); padding:16px; border-left:4px solid #3b82f6;">
              <div style="font-size:0.7rem; color:var(--text-muted); font-weight:700;">TOTAL MENU ITEMS</div>
              <div style="font-size:1.8rem; font-weight:800; color:#3b82f6; margin-top:4px;">${k.foodTotal + k.barTotal}</div>
              <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">${k.foodTotal} Food + ${k.barTotal} Bar</div>
            </div>
            <div class="card" style="background:var(--bg-surface-1); padding:16px; border-left:4px solid #10b981;">
              <div style="font-size:0.7rem; color:var(--text-muted); font-weight:700;">RECIPE & SKU COVERAGE</div>
              <div style="font-size:1.8rem; font-weight:800; color:#10b981; margin-top:4px;">${k.overallCoveragePct}%</div>
              <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">${k.foodLinked + k.barDirectMapped + k.cocktailsLinked} Linked</div>
            </div>
            <div class="card" style="background:var(--bg-surface-1); padding:16px; border-left:4px solid #f59e0b;">
              <div style="font-size:0.7rem; color:var(--text-muted); font-weight:700;">RECIPE MISSING (NON-BLOCKING)</div>
              <div style="font-size:1.8rem; font-weight:800; color:#f59e0b; margin-top:4px;">${k.foodMissing + k.cocktailsMissing}</div>
              <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">Will sell without auto-deduction</div>
            </div>
            <div class="card" style="background:var(--bg-surface-1); padding:16px; border-left:4px solid #8b5cf6;">
              <div style="font-size:0.7rem; color:var(--text-muted); font-weight:700;">SIMULATED AVG FOOD COST</div>
              <div style="font-size:1.8rem; font-weight:800; color:#8b5cf6; margin-top:4px;">${k.avgFoodCost}%</div>
              <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">Healthy benchmark &lt; 32%</div>
            </div>
          </div>

          <!-- Database Diff Matrix Card -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg);">
            <h4 style="font-size:1rem; margin-bottom:12px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em;">
              🔄 Database Synchronization Diff
            </h4>
            <div class="grid grid-cols-3 gap-md">
              <div style="padding:14px; background:var(--bg-surface-2); border-radius:6px; border-left:3px solid var(--status-success);">
                <div style="font-weight:700; color:var(--status-success);">➕ Items to Create: ${d.toCreateCount}</div>
                <div style="font-size:0.8rem; color:var(--text-muted); margin-top:4px;">New dish/drink codes added to menu</div>
              </div>
              <div style="padding:14px; background:var(--bg-surface-2); border-radius:6px; border-left:3px solid #3b82f6;">
                <div style="font-weight:700; color:#3b82f6;">✏️ Items to Update: ${d.toUpdateCount}</div>
                <div style="font-size:0.8rem; color:var(--text-muted); margin-top:4px;">Prices, variants, or categories updated</div>
              </div>
              <div style="padding:14px; background:var(--bg-surface-2); border-radius:6px; border-left:3px solid #6b7280;">
                <div style="font-weight:700; color:var(--text-muted);">📦 Omitted active items: ${d.toArchiveCount}</div>
                <div style="font-size:0.8rem; color:var(--text-muted); margin-top:4px;">Not archived unless you explicitly approve below</div>
              </div>
            </div>
          </div>

          ${d.toArchiveCount > 0 ? `
            <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md); border:1px solid var(--border-subtle);">
              <label style="display:flex; gap:10px; align-items:flex-start; font-size:0.875rem;">
                <input type="checkbox" id="chk-archive-omitted-items" style="margin-top:3px;">
                <span><strong>Explicitly approve archiving ${d.toArchiveCount} omitted active item(s).</strong><br><span style="color:var(--text-muted);">Leave unchecked to preserve every omitted item. Archived items are soft-archived; no menu records are physically deleted.</span></span>
              </label>
            </div>
          ` : ''}

          ${v.errors.length > 0 ? `
            <div class="card" style="background:rgba(239, 68, 68, 0.08); border:1px solid var(--status-danger); padding:var(--space-md);">
              <div style="font-weight:800; color:var(--status-danger); margin-bottom:6px;">🛑 Validation Errors (${v.errors.length}):</div>
              <ul style="margin:0 0 0 16px; font-size:0.85rem; color:var(--status-danger); line-height:1.5;">
                ${v.errors.map(err => `<li>${err}</li>`).join('')}
              </ul>
            </div>
          ` : ''}

          ${v.warnings.length > 0 ? `
            <div class="card" style="background:rgba(245, 158, 11, 0.08); border:1px solid var(--status-warning); padding:var(--space-md);">
              <div style="font-weight:800; color:var(--status-warning); margin-bottom:6px;">⚠️ Advisory Notices (${v.warnings.length}):</div>
              <ul style="margin:0 0 0 16px; font-size:0.85rem; color:var(--text-muted); line-height:1.5;">
                ${v.warnings.slice(0, 10).map(w => `<li>${w}</li>`).join('')}
                ${v.warnings.length > 10 ? `<li><em>...and ${v.warnings.length - 10} more advisory notices.</em></li>` : ''}
              </ul>
            </div>
          ` : ''}
        </div>
      `;
    }

    return `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        <div class="grid grid-cols-2 gap-lg">
          <!-- Card 1: 5-Tab Master Excel Workbook -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg); border-left:4px solid var(--accent-primary);">
            <div style="font-size:0.75rem; color:var(--accent-primary); font-weight:700; text-transform:uppercase;">COORDINATED 5-TAB WORKBOOK (RECOMMENDED)</div>
            <h3 style="font-size:1.3rem; margin-top:4px;">📊 Master Menu & Recipes Workbook (.xlsx)</h3>
            <p style="font-size:0.875rem; color:var(--text-muted); margin-top:6px;">
              Manage Categories, Food Dishes, Bar Drinks, and Recipe BOMs in one coordinated Excel workbook with real-time referential validation.
            </p>

            <div style="display:flex; gap:8px; margin-top:16px; flex-wrap:wrap;">
              <button class="btn-primary btn-export-master-excel" style="padding:10px 16px; font-weight:700; flex:1; min-width:180px;">
                📤 Export Live Master (.xlsx)
              </button>
              <button class="btn-secondary btn-download-master-template" style="padding:10px 16px; font-weight:600; flex:1; min-width:180px;">
                📄 Download Starter Template
              </button>
            </div>

            <div style="margin-top:14px;">
              <label class="btn-secondary" style="display:block; text-align:center; padding:12px; font-weight:700; cursor:pointer; background:var(--bg-surface-2); border:1px dashed var(--accent-primary);">
                📁 Upload & Analyze Master Excel (.xlsx)
                <input type="file" id="inp-upload-master-workbook" accept=".xlsx, .xls" style="display:none;">
              </label>
            </div>
          </div>

          <!-- Card 2: 1-Click Final Food Menu Clean Sweep -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg);">
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">CLEAN-SWEEP FINAL MENU</div>
            <h3 style="font-size:1.3rem; margin-top:4px;">✨ Load Final Food Menu (54 Dishes)</h3>
            <p style="font-size:0.875rem; color:var(--text-muted); margin-top:6px;">
              Archives obsolete food items and loads the final Chef Varun Inamdar menu (Soups, Sharing Plates, Tandoor, Wood Grill, Chinese, Regional Curries, Breads, Desserts).
            </p>

            <div style="margin-top:16px;">
              <button class="btn-secondary btn-load-actual-menu" style="padding:12px 20px; font-weight:700; width:100%;">
                ✨ Clean-Sweep Import Final Food Menu (54 Dishes)
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 4. ⚡ AVAILABILITY LINE CONTROL TAB
  renderAvailabilityTab(tenantId) {
    const items = kitchenMenuModel.getAll(tenantId, { showArchived: false, domain: 'KITCHEN' });

    return `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md);">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <h3 style="font-size:1.1rem; margin:0;">⚡ Live Service Line Availability Control</h3>
              <p style="font-size:0.85rem; color:var(--text-muted); margin-top:2px;">
                Instant 1-tap toggles for Chef to mark items Available, Paused, or Sold Out during live service.
              </p>
            </div>
            <span class="badge badge-info">FAST LINE TOGGLE MODE</span>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-md">
          ${items.length > 0 ? items.map(item => {
            const status = item.availabilityStatus || 'AVAILABLE';
            const cardBorder = status === 'AVAILABLE' ? 'var(--status-success)' : (status === 'PAUSED' ? 'var(--status-warning)' : 'var(--status-danger)');
            return `
              <div class="card" style="background:var(--bg-surface-1); border-left:4px solid ${cardBorder}; padding:var(--space-md); display:flex; flex-direction:column; justify-content:space-between;">
                <div>
                  <div style="display:flex; justify-content:space-between; align-items:flex-start;">
                    <div style="font-weight:700; font-size:1rem;">${item.itemName}</div>
                    <span class="badge ${item.dietaryType === 'VEG' ? 'badge-success' : 'badge-danger'}">${item.dietaryType}</span>
                  </div>
                  <div style="font-size:0.75rem; color:var(--text-muted); margin-top:2px;">${item.category} • ₹${item.sellingPrice}</div>
                </div>

                <div style="margin-top:14px; display:flex; gap:4px;">
                  <button class="btn-secondary btn-quick-avail ${status === 'AVAILABLE' ? 'active' : ''}" data-id="${item.id}" data-status="AVAILABLE" style="flex:1; padding:6px 4px; font-size:0.75rem; ${status === 'AVAILABLE' ? 'background:var(--status-success); color:#fff;' : ''}">
                    🟢 Available
                  </button>
                  <button class="btn-secondary btn-quick-avail ${status === 'PAUSED' ? 'active' : ''}" data-id="${item.id}" data-status="PAUSED" style="flex:1; padding:6px 4px; font-size:0.75rem; ${status === 'PAUSED' ? 'background:var(--status-warning); color:#fff;' : ''}">
                    🟡 Paused
                  </button>
                  <button class="btn-secondary btn-quick-avail ${status === 'SOLD_OUT' ? 'active' : ''}" data-id="${item.id}" data-status="SOLD_OUT" style="flex:1; padding:6px 4px; font-size:0.75rem; ${status === 'SOLD_OUT' ? 'background:var(--status-danger); color:#fff;' : ''}">
                    🔴 Sold Out
                  </button>
                </div>
              </div>
            `;
          }).join('') : `
            <div style="grid-column: span 3; text-align:center; padding:40px; color:var(--text-muted);">
              No items available in menu catalog. Please load or import menu items first.
            </div>
          `}
        </div>
      </div>
    `;
  }

  // 5. ₹ CATCH PRICING — manual selling-price maintenance for market-priced dishes
  renderCatchPricingTab(tenantId) {
    const items = kitchenMenuModel.getMarketPricedItems(tenantId);
    const rows = items.map(item => {
      const currentPrice = Number(item.sellingPrice) > 0
        ? `₹${Number(item.sellingPrice).toLocaleString('en-IN')}`
        : '<span class="badge badge-warning">Price not set</span>';
      const updatedAt = item.updatedAt || item.updated_at;
      const updatedLabel = updatedAt && !Number.isNaN(new Date(updatedAt).getTime())
        ? new Date(updatedAt).toLocaleString('en-IN')
        : 'Not updated yet';
      const isFreshCatch = String(item.itemCode || '').toUpperCase() === 'MENU-IRC-006';

      return `
        <tr>
          <td>
            <div style="font-weight:700;">${escapeMenuHtml(item.itemName)}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">${escapeMenuHtml(item.itemCode)}</div>
            ${isFreshCatch ? '<span class="badge badge-info" style="margin-top:6px;">Editable daily catch</span>' : ''}
          </td>
          <td style="font-weight:700;">${currentPrice}</td>
          <td style="font-size:0.8rem; color:var(--text-muted);">${escapeMenuHtml(updatedLabel)}</td>
          <td>
            <div style="display:flex; flex-direction:column; gap:8px; min-width:240px;">
              ${isFreshCatch ? `
                <label style="font-size:0.75rem; font-weight:700;">Today's Catch / Dish Name</label>
                <input
                  type="text"
                  class="inp-catch-name"
                  data-id="${escapeMenuHtml(item.id)}"
                  value="${escapeMenuHtml(item.itemName)}"
                  maxlength="120"
                  placeholder="e.g. Tandoori Surmai"
                  aria-label="Today's catch dish name"
                  style="width:100%; padding:8px;"
                >
                <label style="font-size:0.75rem; font-weight:700;">Menu Description</label>
                <textarea
                  class="inp-catch-description"
                  data-id="${escapeMenuHtml(item.id)}"
                  maxlength="500"
                  rows="2"
                  placeholder="Describe today's fresh catch..."
                  aria-label="Today's catch menu description"
                  style="width:100%; padding:8px; resize:vertical;"
                >${escapeMenuHtml(item.description || '')}</textarea>
              ` : ''}
              <div style="display:flex; gap:8px; align-items:center;">
                <span>₹</span>
                <input
                  type="number"
                  class="inp-catch-price"
                  data-id="${escapeMenuHtml(item.id)}"
                  value="${Number(item.sellingPrice) > 0 ? Number(item.sellingPrice) : ''}"
                  min="1"
                  step="1"
                  inputmode="numeric"
                  placeholder="Enter price"
                  aria-label="New selling price for ${escapeMenuHtml(item.itemName)}"
                  style="width:140px; padding:8px;"
                >
                <button type="button" class="btn-primary btn-save-catch-price" data-id="${escapeMenuHtml(item.id)}" style="padding:8px 14px;">
                  Save
                </button>
              </div>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    return `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg);">
          <h3 style="font-size:1.15rem; margin:0 0 6px;">₹ Catch Pricing</h3>
          <p style="font-size:0.875rem; color:var(--text-muted);">
            Set the customer selling price for catch-priced dishes. The latest price stays active until someone changes it.
            For Fresh Catch of the Day, enter the actual dish name and menu description as well.
          </p>
        </div>

        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Menu Item</th>
                <th>Current Selling Price</th>
                <th>Last Updated</th>
                <th>Dish Details & New Price</th>
              </tr>
            </thead>
            <tbody>
              ${rows || '<tr><td colspan="4" style="text-align:center; padding:32px; color:var(--text-muted);">No catch-priced menu items found.</td></tr>'}
            </tbody>
          </table>
        </div>
        <div style="font-size:0.8rem; color:var(--text-muted);">
          Changes apply to new order items. Existing order lines keep their saved price and description.
        </div>
      </div>
    `;
  }

  // 6. 🔗 RECIPE STATUS TAB (K-03 Preparation)
  renderRecipeStatusTab(linkageStats, tenantId) {
    const items = kitchenMenuModel.getAll(tenantId, { showArchived: false, domain: 'KITCHEN' });

    return `
      <div style="display:flex; flex-direction:column; gap:var(--space-lg);">
        <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg);">
          <h3 style="font-size:1.2rem; margin-bottom:4px;">🔗 K-03 Recipe & BOM Linkage Preparation</h3>
          <p style="color:var(--text-muted); font-size:0.875rem;">
            Overview of menu dishes linked vs. unlinked to Master Recipes / Bill of Materials (BOM).
          </p>

          <div class="grid grid-cols-2 gap-md" style="margin-top:16px;">
            <div style="padding:16px; background:var(--bg-surface-2); border-radius:8px; text-align:center;">
              <div style="font-size:2rem; font-weight:800; color:var(--status-success);">${linkageStats.linkedCount}</div>
              <div style="font-size:0.85rem; font-weight:600;">Recipe Linked (${Math.round((linkageStats.linkedCount / (linkageStats.total || 1)) * 100)}%)</div>
            </div>
            <div style="padding:16px; background:var(--bg-surface-2); border-radius:8px; text-align:center;">
              <div style="font-size:2rem; font-weight:800; color:var(--status-warning);">${linkageStats.missingCount}</div>
              <div style="font-size:0.85rem; font-weight:600;">Recipe Missing (${Math.round((linkageStats.missingCount / (linkageStats.total || 1)) * 100)}%)</div>
            </div>
          </div>
        </div>

        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Item Code & Name</th>
                <th>Category</th>
                <th>Recipe Link Status</th>
                <th>Target Recipe Pointer</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(item => `
                <tr>
                  <td>
                    <div style="font-weight:600;">${item.itemName}</div>
                    <div style="font-size:0.75rem; color:var(--text-muted);">${item.itemCode}</div>
                  </td>
                  <td><span class="badge badge-info">${item.category}</span></td>
                  <td>
                    ${item.recipeId ? `<span class="badge badge-success">✓ Linked</span>` : `<span class="badge badge-warning">Recipe Missing</span>`}
                  </td>
                  <td style="font-size:0.85rem; color:var(--text-muted);">
                    <code>${item.recipeId || 'Unassigned — Awaiting K-03 Recipes'}</code>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }


  // Handle File Upload (CSV / XLSX using SheetJS)
  handleFileUpload(file, tenantId) {
    if (!file) return;

    this.importFileName = file.name;
    this.importPreviewRows = [];
    this.importErrors = [];

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        if (window.XLSX) {
          const data = new Uint8Array(e.target.result);
          const workbook = window.XLSX.read(data, { type: 'array' });
          const firstSheetName = workbook.SheetNames[0];
          const worksheet = workbook.Sheets[firstSheetName];
          const rows = window.XLSX.utils.sheet_to_json(worksheet);

          this.importPreviewRows = rows;
          this.updateContent();
        } else {
          alert('XLSX library not loaded. Please try standard CSV file.');
        }
      } catch (err) {
        alert(`Failed to parse file: ${err.message}`);
      }
    };

    reader.readAsArrayBuffer(file);
  }

  downloadCSVTemplate() {
    const csvContent = 'Item Name,Category,Price,Dietary Type,Description,Portion Size\n' +
      'Kokum & Coconut Soup,SOUPS,240,VEG,Tangy coconut broth,250ml\n' +
      'Surmai Tawa Fry,STARTERS - FROM THE SEA,550,NON_VEG,Seared King Mackerel steaks,2 steaks\n';

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'kitchen_menu_import_template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  // Standard Full-Page Dish & Variant Editor View
  renderDishEditorTab(tenantId) {
    const item = this.editingItem;
    const isEdit = Boolean(item);
    const hasVariants = item ? Boolean(item.hasVariants || (Array.isArray(item.variants) && item.variants.length > 0)) : false;
    
    const initialVariants = (item && Array.isArray(item.variants) && item.variants.length > 0)
      ? item.variants.map(v => ({
          ...v,
          variantId: v.variantId || v.id || v.variantCode || `var-${item.id}-${v.servingSize || v.name || 'variant'}`,
          variantName: v.variantName || v.name || (v.servingSize ? `${v.servingSize} ${v.servingUnit || 'ml'}` : 'Standard'),
          price: v.price ?? v.sellingPrice ?? item.sellingPrice ?? 0,
          sku: v.sku || v.variantCode || v.linkedInventorySku || '',
          portionSize: v.portionSize || v.portion_size || (v.servingSize ? `${v.servingSize} ${v.servingUnit || 'ml'}` : '')
        }))
      : [
          { variantId: `var-${Date.now()}-1`, variantName: 'Half', price: (item ? item.sellingPrice : 250), sku: `${item ? item.itemCode : 'MENU-101'}-HALF`, portionSize: '1/2 Portion', bomMode: 'INDEPENDENT', scalingFactor: 1.0, is86: false },
          { variantId: `var-${Date.now()}-2`, variantName: 'Full', price: (item ? Math.round((item.sellingPrice || 300) * 1.6) : 450), sku: `${item ? item.itemCode : 'MENU-101'}-FULL`, portionSize: 'Full Portion', bomMode: 'DERIVED', scalingFactor: 1.65, is86: false }
        ];

    return `
      <div class="animate-fade-in" style="display:flex; flex-direction:column; gap:var(--space-lg);">
        
        <!-- EDITOR TOP HEADER BAR -->
        <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg); border:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div style="display:flex; align-items:center; gap:14px;">
            <button class="btn-secondary" id="btn-editor-back-catalog" style="padding:8px 14px; font-weight:700;">
              ← Back to Catalog
            </button>
            <div>
              <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">FULL-PAGE DISH & VARIANT STUDIO</div>
              <h2 style="font-size:1.6rem; margin:2px 0 0; color:var(--text-primary);">
                ${isEdit ? `✏️ Editing Dish: ${item.itemName}` : '➕ Create New Menu Dish'}
              </h2>
            </div>
          </div>

          <div style="display:flex; gap:10px;">
            <button class="btn-secondary" id="btn-editor-cancel" style="padding:10px 16px; font-weight:600;">Cancel</button>
            <button class="btn-primary" id="btn-editor-save-top" style="padding:10px 20px; font-weight:800; background:var(--accent-primary); color:#000;">
              💾 Save Dish & Sync Variants
            </button>
          </div>
        </div>

        <form id="form-full-dish-editor" style="display:flex; flex-direction:column; gap:var(--space-lg);">
          
          <!-- CARD 1: MASTER DISH IDENTITY & PRICING -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg); border:1px solid var(--border-subtle);">
            <h3 style="font-size:1.2rem; margin:0 0 16px; border-bottom:1px solid var(--border-subtle); padding-bottom:8px;">
              📋 Master Dish Identity & Attributes
            </h3>

            <div style="display:flex; flex-direction:column; gap:16px;">
              <div class="grid grid-cols-3 gap-md">
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Item Code / SKU *</label>
                  <input type="text" id="inp-editor-code" value="${item ? item.itemCode : `MENU-${Math.floor(1000 + Math.random() * 9000)}`}" required style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); font-family:monospace; box-sizing:border-box;">
                </div>
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Master Dish Name *</label>
                  <input type="text" id="inp-editor-name" value="${item ? item.itemName : ''}" required placeholder="e.g. Butter Chicken" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                </div>
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Master Base Price (₹) *</label>
                  <input type="number" id="inp-editor-price" value="${item ? item.sellingPrice : 350}" required style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                </div>
              </div>
              <div class="grid grid-cols-2 gap-md">
                <div><label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">AC Price (₹)</label><input type="number" min="0" step="0.01" id="inp-editor-price-ac" value="${item && item.sellingPriceAC != null ? item.sellingPriceAC : ''}" placeholder="Optional — falls back to base" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;"></div>
                <div><label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Non-AC Price (₹)</label><input type="number" min="0" step="0.01" id="inp-editor-price-non-ac" value="${item && item.sellingPriceNonAC != null ? item.sellingPriceNonAC : ''}" placeholder="Optional — falls back to base" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;"></div>
              </div>

              <div class="grid grid-cols-4 gap-md">
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Category *</label>
                  <input type="text" id="inp-editor-category" value="${item ? item.category : 'MAINS - COASTAL CURRIES'}" required style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                </div>
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Dietary Type</label>
                  <select id="inp-editor-dietary" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                    <option value="VEG" ${item && item.dietaryType === 'VEG' ? 'selected' : ''}>🟢 VEG</option>
                    <option value="NON_VEG" ${item && item.dietaryType === 'NON_VEG' ? 'selected' : ''}>🔴 NON-VEG</option>
                    <option value="EGG" ${item && item.dietaryType === 'EGG' ? 'selected' : ''}>🟡 EGG</option>
                    <option value="VEGAN" ${item && item.dietaryType === 'VEGAN' ? 'selected' : ''}>🌱 VEGAN</option>
                  </select>
                </div>
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Master Portion Specs</label>
                  <input type="text" id="inp-editor-portion" value="${item ? item.portionSize : '1 Portion'}" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                </div>
                <div>
                  <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Station Routing</label>
                  <select id="inp-editor-routing" style="width:100%; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                    <option value="KITCHEN_LINE" ${!item || item.routing === 'KITCHEN_LINE' ? 'selected' : ''}>🍳 Main Kitchen Line</option>
                    <option value="BAR_LINE" ${item && item.routing === 'BAR_LINE' ? 'selected' : ''}>🍹 Bar Station</option>
                    <option value="TANDOOR_LINE" ${item && item.routing === 'TANDOOR_LINE' ? 'selected' : ''}>🔥 Tandoor Station</option>
                  </select>
                </div>
              </div>

              <div>
                <label style="display:block; font-size:0.8rem; font-weight:700; margin-bottom:4px;">Dish Description</label>
                <textarea id="inp-editor-desc" style="width:100%; height:70px; padding:10px; border-radius:6px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">${item ? item.description : ''}</textarea>
              </div>
            </div>
          </div>

          <!-- CARD 2: FIRST-CLASS PORTION & SIZE VARIANTS (BOM LINKED) -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-lg); border:1px solid var(--border-subtle);">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--border-subtle); padding-bottom:12px; margin-bottom:16px;">
              <div>
                <h3 style="font-size:1.2rem; margin:0;">📦 Portion & Size Variants (BOM Attached)</h3>
                <p style="font-size:0.85rem; color:var(--text-muted); margin-top:2px;">
                  Define portion variants (e.g., Half, Full, 6", 9", 11", Single, Family). Each variant has its own price, BOM Mode, and 86 status.
                </p>
              </div>
              
              <div style="display:flex; align-items:center; gap:10px;">
                <label style="display:flex; align-items:center; gap:8px; font-weight:700; font-size:0.9rem; cursor:pointer;">
                  <input type="checkbox" id="chk-enable-variants" ${hasVariants || true ? 'checked' : ''} style="width:18px; height:18px; cursor:pointer;">
                  Enable Variants for this Dish
                </label>
                <button type="button" class="btn-primary" id="btn-add-variant-row" style="padding:8px 14px; font-size:0.85rem; font-weight:700;">
                  ➕ Add Variant Line
                </button>
              </div>
            </div>

            <!-- VARIANTS BUILDER TABLE -->
            <div style="overflow-x:auto;">
              <table style="width:100%; border-collapse:collapse; font-size:0.85rem;" id="table-variants-builder">
                <thead>
                  <tr style="border-bottom:2px solid var(--border-subtle); text-align:left; color:var(--text-secondary); font-size:0.75rem;">
                    <th style="padding:8px 6px;">Variant Name</th>
                    <th style="padding:8px 6px; width:110px;">Base (₹)</th><th style="padding:8px 6px; width:110px;">AC (₹)</th><th style="padding:8px 6px; width:110px;">Non-AC (₹)</th>
                    <th style="padding:8px 6px; width:120px;">Variant SKU</th>
                    <th style="padding:8px 6px; width:140px;">Portion Specs</th>
                    <th style="padding:8px 6px; width:140px;">BOM Mode</th>
                    <th style="padding:8px 6px; width:90px;">Scale Factor</th>
                    <th style="padding:8px 6px; width:130px;">86 Status</th>
                    <th style="padding:8px 6px; width:150px;">BOM Recipe Link</th>
                    <th style="padding:8px 6px; width:60px; text-align:center;">Action</th>
                  </tr>
                </thead>
                <tbody id="tbody-variants-list">
                  ${initialVariants.map((v, idx) => `
                    <tr class="variant-row" data-v-id="${v.variantId || v.id || `var-${idx}`}" style="border-bottom:1px solid var(--border-subtle);">
                      <td style="padding:8px 4px;">
                        <input type="text" class="v-inp-name" value="${v.variantName || ''}" placeholder="e.g. Half" required style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); font-weight:700; color:var(--text-primary); box-sizing:border-box;">
                      </td>
                      <td style="padding:8px 4px;"><input type="number" class="v-inp-price" value="${v.price ?? v.sellingPrice ?? 0}" required style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); font-weight:800; color:var(--accent-primary); box-sizing:border-box;"></td>
                      <td style="padding:8px 4px;"><input type="number" min="0" step="0.01" class="v-inp-price-ac" value="${v.sellingPriceAC ?? ''}" placeholder="—" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); box-sizing:border-box;"></td>
                      <td style="padding:8px 4px;"><input type="number" min="0" step="0.01" class="v-inp-price-non-ac" value="${v.sellingPriceNonAC ?? ''}" placeholder="—" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); box-sizing:border-box;"></td>
                      <td style="padding:8px 4px;">
                        <input type="text" class="v-inp-sku" value="${v.sku || ''}" placeholder="SKU" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); font-family:monospace; color:var(--text-muted); box-sizing:border-box;">
                      </td>
                      <td style="padding:8px 4px;">
                        <input type="text" class="v-inp-portion" value="${v.portionSize || ''}" placeholder="e.g. 250g chicken" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-secondary); box-sizing:border-box;">
                      </td>
                      <td style="padding:8px 4px;">
                        <select class="v-sel-mode" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                          <option value="INDEPENDENT" ${v.bomMode === 'INDEPENDENT' ? 'selected' : ''}>INDEPENDENT BOM</option>
                          <option value="DERIVED" ${v.bomMode === 'DERIVED' ? 'selected' : ''}>DERIVED (Scaled)</option>
                        </select>
                      </td>
                      <td style="padding:8px 4px;">
                        <input type="number" step="0.05" class="v-inp-scale" value="${v.scalingFactor || 1.0}" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                      </td>
                      <td style="padding:8px 4px;">
                        <select class="v-sel-86" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                          <option value="false" ${!v.is86 ? 'selected' : ''}>🟢 AVAILABLE</option>
                          <option value="true" ${v.is86 ? 'selected' : ''}>🔴 86 SOLD OUT</option>
                        </select>
                      </td>
                      <td style="padding:8px 4px;">
                        <button type="button" class="btn-secondary btn-link-variant-bom" data-v-name="${v.variantName}" style="width:100%; padding:6px; font-size:0.75rem; font-weight:700; display:flex; align-items:center; justify-content:center; gap:4px;">
                          <span>🔗</span> View/Link BOM
                        </button>
                      </td>
                      <td style="padding:8px 4px; text-align:center;">
                        <button type="button" class="btn-remove-v-row" style="background:transparent; color:var(--status-danger); border:none; cursor:pointer; font-size:1.1rem; padding:4px;">
                          🗑️
                        </button>
                      </td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>

          <!-- CARD 3: BOTTOM ACTION TOOLBAR -->
          <div class="card" style="background:var(--bg-surface-1); padding:var(--space-md) var(--space-lg); border:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
            <div style="font-size:0.85rem; color:var(--text-muted);">
              Changes will update live Menu Master & auto-sync BOM inventory deduction schemas.
            </div>

            <div style="display:flex; gap:12px;">
              <button type="button" class="btn-secondary" id="btn-editor-cancel-bottom" style="padding:10px 18px; font-weight:600;">
                Cancel / Discard
              </button>
              <button type="submit" class="btn-primary" style="padding:10px 24px; font-weight:800; background:var(--accent-primary); color:#000;">
                💾 Save Menu Item & Sync Variants
              </button>
            </div>
          </div>

        </form>

      </div>
    `;
  }

  // Bind Full-Page Dish Editor Form Events
  bindEvents(tenantId) {
    // Menu Review cloud writes are manager-triggered and resumable.
    const syncReviewBtn = this.container.querySelector('#btn-menu-review-sync');
    const retryReviewBtn = this.container.querySelector('#btn-menu-review-retry');
    const discardReviewBtn = this.container.querySelector('#btn-menu-review-discard');
    const runReviewSync = async (retry = false) => {
      const btn = retry ? retryReviewBtn : syncReviewBtn;
      if (!btn) return;
      if (!confirm('This is the only action that writes the reviewed menu and recipes to Supabase. Continue?')) return;
      btn.disabled = true;
      btn.textContent = '⏳ Syncing…';
      try {
        const result = retry ? await menuReviewStore.retryFailed() : await menuReviewStore.syncApproved();
        const counts = result.counts || {};
        if (result.success) {
          alert(`Sync completed: ${counts.synced || 0} records verified in Supabase. The reviewed snapshot is now active.`);
          menuReviewStore.finish();
        } else {
          alert(`Sync incomplete: ${counts.synced || 0} synced, ${counts.failed || 0} failed, ${counts.pending || 0} pending. Retry is safe; successful items will be skipped.`);
        }
      } catch (error) {
        alert(`Sync did not complete: ${error.message}. Your local review and retry manifest have been retained.`);
      }
      this.updateContent();
    };
    syncReviewBtn?.addEventListener('click', () => runReviewSync(false));
    retryReviewBtn?.addEventListener('click', () => runReviewSync(true));
    discardReviewBtn?.addEventListener('click', () => {
      if (!confirm('Discard the local review and restore the original live menu view? No Supabase data will be changed.')) return;
      menuReviewStore.discard();
      this.updateContent();
    });

    // Delegate catch-price saves from the persistent view container.
    // The tab body is replaced during renders, so transient button listeners are unsafe.
    if (this._catchPricingListenerContainer !== this.container) {
      this._catchPricingListenerContainer = this.container;
      this.container.addEventListener('click', async (event) => {
        const btn = event.target?.closest?.('.btn-save-catch-price');
        if (!btn || !this.container.contains(btn)) return;

        event.preventDefault();
        event.stopPropagation();

        const itemId = btn.dataset.id;
        const row = btn.closest('tr') || this.container;
        const priceInput = row.querySelector('.inp-catch-price');
        const price = priceInput ? Number(priceInput.value) : NaN;
        const nameInput = row.querySelector('.inp-catch-name');
        const descriptionInput = row.querySelector('.inp-catch-description');

        if (!Number.isFinite(price) || price <= 0) {
          alert('Enter a selling price greater than zero.');
          if (priceInput) priceInput.focus();
          return;
        }
        if (nameInput && !nameInput.value.trim()) {
          alert("Enter today's catch dish name.");
          nameInput.focus();
          return;
        }

        btn.disabled = true;
        const originalLabel = btn.textContent;
        btn.textContent = 'Saving...';
        try {
          const result = await kitchenMenuModel.updateMarketPrice(itemId, price, {
            ...(nameInput ? { itemName: nameInput.value } : {}),
            ...(descriptionInput ? { description: descriptionInput.value } : {})
          });
          const syncMessage = result.syncStatus === 'SYNCED'
            ? 'Catch price and menu details saved to the shared menu.'
            : result.syncStatus === 'QUEUED'
              ? 'Catch price and menu details saved on this device and queued for sync when online.'
              : 'Catch price and menu details saved on this device. Cloud sync is not currently available.';
          alert(syncMessage);
          this.updateContent();
        } catch (error) {
          btn.disabled = false;
          btn.textContent = originalLabel;
          alert(error.message || 'Unable to save catch price and menu details. No success was reported.');
        }
      });
    }

    // If we're in full-page Dish Editor view:
    if (this.activeTab === 'edit_dish') {
      const backBtn = this.container.querySelector('#btn-editor-back-catalog');
      if (backBtn) {
        backBtn.addEventListener('click', () => {
          this.activeTab = 'catalog';
          this.updateContent();
        });
      }

      const cancelBtn = this.container.querySelector('#btn-editor-cancel');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
          this.activeTab = 'catalog';
          this.updateContent();
        });
      }

      const cancelBottomBtn = this.container.querySelector('#btn-editor-cancel-bottom');
      if (cancelBottomBtn) {
        cancelBottomBtn.addEventListener('click', () => {
          this.activeTab = 'catalog';
          this.updateContent();
        });
      }

      // Add New Variant Row Button
      const addVRowBtn = this.container.querySelector('#btn-add-variant-row');
      if (addVRowBtn) {
        addVRowBtn.addEventListener('click', () => {
          const tbody = this.container.querySelector('#tbody-variants-list');
          if (!tbody) return;
          const vIdx = tbody.children.length + 1;
          const newRow = document.createElement('tr');
          newRow.className = 'variant-row';
          newRow.dataset.vId = `var-${Date.now()}-${vIdx}`;
          newRow.style.borderBottom = '1px solid var(--border-subtle)';
          newRow.innerHTML = `
            <td style="padding:8px 4px;">
              <input type="text" class="v-inp-name" value="Variant ${vIdx}" required style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); font-weight:700; color:var(--text-primary); box-sizing:border-box;">
            </td>
            <td style="padding:8px 4px;"><input type="number" class="v-inp-price" value="300" required style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); font-weight:800; color:var(--accent-primary); box-sizing:border-box;"></td>
            <td style="padding:8px 4px;"><input type="number" min="0" step="0.01" class="v-inp-price-ac" placeholder="—" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); box-sizing:border-box;"></td>
            <td style="padding:8px 4px;"><input type="number" min="0" step="0.01" class="v-inp-price-non-ac" placeholder="—" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); box-sizing:border-box;"></td>
            <td style="padding:8px 4px;">
              <input type="text" class="v-inp-sku" value="SKU-${vIdx}" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); font-family:monospace; color:var(--text-muted); box-sizing:border-box;">
            </td>
            <td style="padding:8px 4px;">
              <input type="text" class="v-inp-portion" value="Portion ${vIdx}" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-secondary); box-sizing:border-box;">
            </td>
            <td style="padding:8px 4px;">
              <select class="v-sel-mode" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                <option value="INDEPENDENT">INDEPENDENT BOM</option>
                <option value="DERIVED">DERIVED (Scaled)</option>
              </select>
            </td>
            <td style="padding:8px 4px;">
              <input type="number" step="0.05" class="v-inp-scale" value="1.0" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
            </td>
            <td style="padding:8px 4px;">
              <select class="v-sel-86" style="width:100%; padding:6px; border-radius:4px; border:1px solid var(--border-subtle); background:var(--bg-app); color:var(--text-primary); box-sizing:border-box;">
                <option value="false">🟢 AVAILABLE</option>
                <option value="true">🔴 86 SOLD OUT</option>
              </select>
            </td>
            <td style="padding:8px 4px;">
              <button type="button" class="btn-secondary btn-link-variant-bom" style="width:100%; padding:6px; font-size:0.75rem; font-weight:700; display:flex; align-items:center; justify-content:center; gap:4px;">
                <span>🔗</span> View/Link BOM
              </button>
            </td>
            <td style="padding:8px 4px; text-align:center;">
              <button type="button" class="btn-remove-v-row" style="background:transparent; color:var(--status-danger); border:none; cursor:pointer; font-size:1.1rem; padding:4px;">
                🗑️
              </button>
            </td>
          `;
          tbody.appendChild(newRow);
          this.bindVariantRowEvents(newRow);
        });
      }

      // Bind Remove and Link buttons on existing variant rows
      this.container.querySelectorAll('.variant-row').forEach(row => this.bindVariantRowEvents(row));

      // Handle Full Form Submit
      const form = this.container.querySelector('#form-full-dish-editor');
      if (form) {
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const enableVariants = this.container.querySelector('#chk-enable-variants')?.checked ?? true;
          
          const variantRows = this.container.querySelectorAll('.variant-row');
          const collectedVariants = [];

          variantRows.forEach(row => {
            const vName = row.querySelector('.v-inp-name')?.value || '';
            const vPrice = parseFloat(row.querySelector('.v-inp-price')?.value) || 0;
            const vPriceACRaw = row.querySelector('.v-inp-price-ac')?.value;
            const vPriceNonACRaw = row.querySelector('.v-inp-price-non-ac')?.value;
            const originalVariant = (this.editingItem?.variants || []).find(v => String(v.variantId || v.id || '') === String(row.dataset.vId)) || {};
            const vSku = row.querySelector('.v-inp-sku')?.value || '';
            const vPortion = row.querySelector('.v-inp-portion')?.value || '';
            const vMode = row.querySelector('.v-sel-mode')?.value || 'INDEPENDENT';
            const vScale = parseFloat(row.querySelector('.v-inp-scale')?.value) || 1.0;
            const v86 = row.querySelector('.v-sel-86')?.value === 'true';

            if (vName.trim() !== '') {
              collectedVariants.push({
                ...originalVariant,
                variantId: row.dataset.vId || `var-${Math.random().toString(36).substring(2, 7)}`,
                variantCode: vSku || `VAR-${vName.toUpperCase().replace(/\s+/g, '')}`,
                variantName: vName.trim(),
                price: vPrice,
                sellingPrice: vPrice,
                sellingPriceAC: vPriceACRaw === '' || vPriceACRaw === undefined ? null : Number(vPriceACRaw),
                sellingPriceNonAC: vPriceNonACRaw === '' || vPriceNonACRaw === undefined ? null : Number(vPriceNonACRaw),
                sku: vSku,
                portionSize: vPortion,
                bomMode: vMode,
                scalingFactor: vScale,
                is86: v86,
                isAvailable: !v86
              });
            }
          });

          const itemData = {
            id: this.editingItem ? this.editingItem.id : null,
            itemCode: this.container.querySelector('#inp-editor-code').value,
            itemName: this.container.querySelector('#inp-editor-name').value,
            sellingPrice: parseFloat(this.container.querySelector('#inp-editor-price').value) || 0,
            sellingPriceAC: this.container.querySelector('#inp-editor-price-ac').value === '' ? null : Number(this.container.querySelector('#inp-editor-price-ac').value),
            sellingPriceNonAC: this.container.querySelector('#inp-editor-price-non-ac').value === '' ? null : Number(this.container.querySelector('#inp-editor-price-non-ac').value),
            category: this.container.querySelector('#inp-editor-category').value.toUpperCase(),
            dietaryType: this.container.querySelector('#inp-editor-dietary').value,
            portionSize: this.container.querySelector('#inp-editor-portion').value,
            routing: this.container.querySelector('#inp-editor-routing').value,
            description: this.container.querySelector('#inp-editor-desc').value,
            hasVariants: enableVariants && collectedVariants.length > 0,
            variants: enableVariants ? collectedVariants : [],
            tenantId
          };

          kitchenMenuModel.saveItem(itemData);
          alert(`✨ Saved Menu Dish "${itemData.itemName}" with ${collectedVariants.length} Portion Variants!`);
          this.activeTab = 'catalog';
          this.updateContent();
        });
      }

      return;
    }

    // Standard Sub-tab switching buttons for Catalog view
    this.container.querySelectorAll('.btn-tab-trigger').forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.updateContent();
      });
    });

    // Open Full-Page Add Dish View
    const addBtn = this.container.querySelector('.btn-open-add-modal');
    if (addBtn) {
      addBtn.addEventListener('click', () => {
        this.editingItem = null;
        this.activeTab = 'edit_dish';
        this.updateContent();
      });
    }

    // Catalog Search & Filters
    const searchInp = this.container.querySelector('#inp-catalog-search');
    if (searchInp) {
      searchInp.addEventListener('input', (e) => {
        this.filters.searchQuery = e.target.value;
        const tabContent = this.container.querySelector('#menu-tab-content');
        if (tabContent && this.activeTab === 'catalog') {
          tabContent.innerHTML = this.renderCatalogTab(tenantId, kitchenMenuModel.getStats(tenantId));
          this.bindEvents(tenantId);
        }
      });
    }

    const catSel = this.container.querySelector('#sel-catalog-category');
    if (catSel) {
      catSel.addEventListener('change', (e) => {
        this.filters.category = e.target.value;
        this.updateContent();
      });
    }

    const dietSel = this.container.querySelector('#sel-catalog-dietary');
    if (dietSel) {
      dietSel.addEventListener('change', (e) => {
        this.filters.dietaryType = e.target.value;
        this.updateContent();
      });
    }

    const availSel = this.container.querySelector('#sel-catalog-availability');
    if (availSel) {
      availSel.addEventListener('change', (e) => {
        this.filters.availabilityStatus = e.target.value;
        this.updateContent();
      });
    }

    // Inline Catalog Status Dropdowns
    this.container.querySelectorAll('.sel-item-status').forEach(sel => {
      sel.addEventListener('change', (e) => {
        kitchenMenuModel.toggleAvailability(e.target.dataset.id, e.target.value);
        this.updateContent();
      });
    });

    // Quick Availability Toggles in Availability Tab
    this.container.querySelectorAll('.btn-quick-avail').forEach(btn => {
      btn.addEventListener('click', () => {
        kitchenMenuModel.toggleAvailability(btn.dataset.id, btn.dataset.status);
        this.updateContent();
      });
    });

    // Edit Dish Buttons -> Open Full-Page Editor View
    this.container.querySelectorAll('.btn-edit-dish').forEach(btn => {
      btn.addEventListener('click', () => {
        const item = kitchenMenuModel.getById(btn.dataset.id);
        if (item) {
          this.editingItem = item;
          this.activeTab = 'edit_dish';
          this.updateContent();
        }
      });
    });

    // Archive Dish Buttons (Controlled Lifecycle)
    this.container.querySelectorAll('.btn-archive-dish').forEach(btn => {
      btn.addEventListener('click', () => {
        if (confirm('Archive this dish? It will be moved to ARCHIVED status and hidden from active sales.')) {
          kitchenMenuModel.archiveItem(btn.dataset.id);
          this.updateContent();
        }
      });
    });

    // 1-Click Load Actual Menu Dataset Button
    const loadActualBtn = this.container.querySelector('.btn-load-actual-menu');
    if (loadActualBtn) {
      loadActualBtn.addEventListener('click', () => {
        const res = kitchenMenuModel.importActualMenu(tenantId);
        alert(`✨ Successfully imported ${res.importedCount} actual Anchor coastal menu items!`);
        this.activeTab = 'catalog';
        this.updateContent();
      });
    }

    // Export Master Workbook (.xlsx)
    this.container.querySelectorAll('.btn-export-master-excel').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          btn.disabled = true;
          const origText = btn.innerHTML;
          btn.innerHTML = '⏳ Exporting...';
          await masterMenuWorkbookService.exportMasterWorkbook(tenantId);
          btn.disabled = false;
          btn.innerHTML = origText;
        } catch (err) {
          alert(`Export failed: ${err.message}`);
          btn.disabled = false;
        }
      });
    });

    // Download Master Template (.xlsx)
    const dlTemplateBtn = this.container.querySelector('.btn-download-master-template');
    if (dlTemplateBtn) {
      dlTemplateBtn.addEventListener('click', async () => {
        try {
          dlTemplateBtn.disabled = true;
          await masterMenuWorkbookService.exportMasterWorkbook(tenantId, { fileName: 'Anchor_Menu_Master_Template.xlsx' });
          dlTemplateBtn.disabled = false;
        } catch (err) {
          alert(`Download failed: ${err.message}`);
          dlTemplateBtn.disabled = false;
        }
      });
    }

    // Upload & Analyze Master Workbook (.xlsx)
    const masterFileInp = this.container.querySelector('#inp-upload-master-workbook');
    if (masterFileInp) {
      masterFileInp.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
          this.importFileName = file.name;
          const analysis = await masterMenuWorkbookService.analyzeWorkbook(file, tenantId);
          this.workbookAnalysis = analysis;
          this.updateContent();
        } catch (err) {
          alert(`Analysis failed: ${err.message}`);
        }
      });
    }

    // Download the current active menu snapshot for manual line-by-line verification.
    const snapshotBtn = this.container.querySelector('.btn-export-preimport-snapshot');
    if (snapshotBtn) {
      snapshotBtn.addEventListener('click', async () => {
        try {
          snapshotBtn.disabled = true;
          const original = snapshotBtn.innerHTML;
          snapshotBtn.innerHTML = '⏳ Preparing snapshot...';
          await masterMenuWorkbookService.exportMasterWorkbook(tenantId, { fileName: 'Anchor_Current_Menu_Verification_Snapshot.xlsx' });
          snapshotBtn.disabled = false;
          snapshotBtn.innerHTML = original;
        } catch (err) {
          alert(`Snapshot export failed: ${err.message}`);
          snapshotBtn.disabled = false;
        }
      });
    }

    // Cancel / Re-upload Workbook
    const cancelWbBtn = this.container.querySelector('.btn-cancel-workbook-import');
    if (cancelWbBtn) {
      cancelWbBtn.addEventListener('click', () => {
        this.workbookAnalysis = null;
        this.importFileName = '';
        this.updateContent();
      });
    }

    // Commit Synchronized Master Workbook
    const commitWbBtn = this.container.querySelector('.btn-commit-workbook-import');
    if (commitWbBtn) {
      commitWbBtn.addEventListener('click', async () => {
        if (!this.workbookAnalysis || !this.workbookAnalysis.valid) return;
        try {
          commitWbBtn.disabled = true;
          commitWbBtn.innerHTML = '⏳ Applying locally...';
          const archiveOmitted = Boolean(this.container.querySelector('#chk-archive-omitted-items')?.checked);
          const res = await masterMenuWorkbookService.commitImport(this.workbookAnalysis, tenantId, { archiveOmitted });
          alert(`🎉 ${res.message}`);
          this.workbookAnalysis = null;
          this.importFileName = '';
          this.activeTab = 'catalog';
          this.updateContent();
        } catch (err) {
          alert(`Commit failed: ${err.message}`);
          commitWbBtn.disabled = false;
          commitWbBtn.innerHTML = '🧪 Apply to Local Menu Only';
        }
      });
    }

    // Download CSV Template
    const templateBtn = this.container.querySelector('.btn-download-template');
    if (templateBtn) {
      templateBtn.addEventListener('click', () => this.downloadCSVTemplate());
    }

    // Upload File Input Listener
    const fileInp = this.container.querySelector('#inp-upload-menu-file');
    if (fileInp) {
      fileInp.addEventListener('change', (e) => this.handleFileUpload(e.target.files[0], tenantId));
    }

    // Confirm Bulk Import Button
    const confirmImportBtn = this.container.querySelector('.btn-confirm-import');
    if (confirmImportBtn) {
      confirmImportBtn.addEventListener('click', () => {
        const res = kitchenMenuModel.importFromRows(this.importPreviewRows, tenantId);
        if (res.success) {
          alert(`✅ Bulk imported ${res.importedCount} menu items successfully!`);
          this.importPreviewRows = [];
          this.importFileName = '';
          this.importErrors = [];
          this.activeTab = 'catalog';
          this.updateContent();
        } else {
          alert(`Import failed: ${res.errors.join('\n')}`);
        }
      });
    }
  }

  bindVariantRowEvents(row) {
    const removeBtn = row.querySelector('.btn-remove-v-row');
    if (removeBtn) {
      removeBtn.addEventListener('click', () => {
        row.remove();
      });
    }

    const linkBtn = row.querySelector('.btn-link-variant-bom');
    if (linkBtn) {
      linkBtn.addEventListener('click', () => {
        const vName = row.querySelector('.v-inp-name')?.value || 'Variant';
        alert(`🔗 Linking BOM Recipe for variant "${vName}". Redirecting to Recipe Studio...`);
      });
    }
  }
}

