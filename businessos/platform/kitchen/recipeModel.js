/**
 * BusinessOS Platform - Kitchen Domain Model (K-03 Recipes & BOM)
 * Manages recipes and recipe_ingredients collections via DataGateway (Supabase + offlineStore cache).
 * Enforces strict reference to Master Inventory itemCode (PD-024).
 * Calculates dynamic costing from inventory valuation, yield %, and wastage %.
 * Implements immutable approval locking, historical cost snapshots, and revision cloning.
 *
 * ARCHITECTURE: Reads from offlineStore cache (populated by bootstrap hydration).
 * All writes go through DataGateway -> Supabase. Ingredient arrays stay embedded
 * in the recipe data blob until recipe_ingredients table schema is confirmed.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { menuReviewStore } from './menuReviewStore.js';
import { kitchenMenuModel } from './kitchenMenuModel.js';
import { inventoryItemModel } from '../inventory/inventoryItemModel.js';

class RecipeModel {
  /**
   * Lazily resolve DataGateway from global app graph.
   * @returns {DataGateway|null}
   */
  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
  }

  /**
   * Fire-and-forget cloud sync for a recipe record.
   * Syncs the recipe header to 'recipes' and all ingredient lines to 'recipe_ingredients'.
   * @param {'create'|'update'} op
   * @param {Object} recipe
   */
  _syncToCloud(op, recipe) {
    if (menuReviewStore.isActive(recipe.tenantId || null)) return;
    const dg = this._getDataGateway();
    if (!dg) return;

    // 1. Sync Recipe Header
    const promise = op === 'create'
      ? dg.create('recipes', recipe)
      : dg.update('recipes', recipe.id, recipe);
    promise
      .then(() => console.log(`[recipeModel] Cloud sync ${op} succeeded for recipe ${recipe.id} (${recipe.recipeName})`))
      .catch(e => console.warn('[recipeModel] Cloud sync error for recipes:', e.message));

    // 2. Sync Recipe Ingredients to recipe_ingredients table
    if (Array.isArray(recipe.ingredients) && recipe.ingredients.length > 0) {
      recipe.ingredients.forEach(ing => {
        const ingId = ing.id || `ri-${recipe.id}-${ing.inventoryItemCode || ing.inventory_item_code}`;
        const ingRecord = {
          id: ingId,
          recipeId: recipe.id,
          tenantId: recipe.tenantId || ing.tenantId,
          inventoryItemCode: ing.inventoryItemCode || ing.inventory_item_code,
          inventoryItemName: ing.inventoryItemName || ing.inventory_item_name,
          itemType: ing.itemType || ing.item_type || 'RAW_MATERIAL',
          quantity: parseFloat(ing.quantity) || 0,
          uom: ing.uom || ing.baseUom || 'KG',
          unitCost: parseFloat(ing.unitCost) || 0,
          lineCost: parseFloat(ing.lineCost) || 0,
          recipeWastagePercent: parseFloat(ing.recipeWastagePercent) || 0,
          data: ing
        };
        dg.create('recipe_ingredients', ingRecord)
          .catch(e => console.warn('[recipeModel] Cloud sync error for recipe_ingredients:', e.message));
      });
    }
  }

  /**
   * Syncs any locally saved recipes and their ingredients to Supabase.
   * NOTE: Disabled automatic startup sync to prevent resurrecting deleted cloud records.
   * Mutations should only be synced via OfflineJournal pending jobs.
   * @param {string|null} tenantId
   */
  syncOfflineRecipesToCloud(tenantId = null) {
    console.log('[recipeModel] Automatic startup cloud sync disabled to enforce Cloud Source-of-Truth.');
    return;
  }

  /**
   * Retrieve recipes for tenant with optional filters
   * @param {string|null} tenantId 
   * @param {Object} filters { status, menuItemId, searchQuery }
   * @returns {Array<Object>}
   */
  getAll(tenantId = null, filters = {}) {
    const rawList = (menuReviewStore.isActive(tenantId) ? menuReviewStore.getCollection('recipes', tenantId) : offlineStore.getCollection('recipes', tenantId)) || [];
    return rawList.filter(recipe => {
      if (tenantId && recipe.tenantId && recipe.tenantId !== tenantId) return false;
      if (filters.status && recipe.status !== filters.status) return false;
      if (filters.menuItemId && recipe.menuItemId !== filters.menuItemId) return false;
      if (filters.searchQuery && filters.searchQuery.trim() !== '') {
        const q = filters.searchQuery.toLowerCase().trim();
        const nameMatch = (recipe.recipeName || '').toLowerCase().includes(q);
        const codeMatch = (recipe.recipeCode || '').toLowerCase().includes(q);
        if (!nameMatch && !codeMatch) return false;
      }
      return true;
    });
  }

  getAllRecipes(tenantId = null, filters = {}) {
    return this.getAll(tenantId, filters);
  }

  /**
   * Get single recipe by ID
   * @param {string} id 
   * @returns {Object|null}
   */
  getById(id) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    return list.find(r => r.id === id) || null;
  }

  /**
   * Get active approved recipe for a menu item or specific variant
   * @param {string} menuItemId 
   * @param {string|null} variantId
   * @returns {Object|null}
   */
  getActiveRecipeForMenuItem(menuItemId, variantId = null) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    const approved = list.filter(r => {
      if (r.menuItemId !== menuItemId || (r.status !== 'APPROVED' && r.status !== 'PUBLISHED')) return false;
      if (variantId) return r.variantId === variantId;
      return !r.variantId;
    });
    if (approved.length === 0) {
      if (variantId) {
        // Fallback to base dish recipe if variant-specific recipe not yet approved
        return this.getActiveRecipeForMenuItem(menuItemId, null);
      }
      return null;
    }
    approved.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    return approved[0];
  }

  /**
   * Get all revisions for a menu item or specific variant
   * @param {string} menuItemId 
   * @param {string|null} variantId
   * @returns {Array<Object>}
   */
  getRevisionsForMenuItem(menuItemId, variantId = null) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    return list.filter(r => {
      if (r.menuItemId !== menuItemId) return false;
      if (variantId) return r.variantId === variantId;
      return true;
    }).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  /**
   * Create new Draft Recipe Header
   * @param {Object} data { recipeName, menuItemId, variantId, variantName, bomMode, scalingFactor, yieldQuantity, yieldUom, portionCount, prepTimeMinutes, cookTimeMinutes, instructions, tenantId }
   * @returns {Object}
   */
  createRecipe(data) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    const now = new Date().toISOString();
    const recipeId = data.id || `rcp-${Math.random().toString(36).substring(2, 9)}`;
    const recipeCode = data.recipeCode || `RCP-${Math.floor(1000 + Math.random() * 9000)}`;

    const session = typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}') : {};
    const tenantId = data.tenantId || session.tenantId || 'tenant_h0qc7wf';

    const newRecipe = {
      id: recipeId,
      recipeCode,
      recipeName: data.recipeName || 'Untitled Recipe',
      menuItemId: data.menuItemId || null,
      menuItemCode: data.menuItemCode || null,
      variantId: data.variantId || null,
      variantName: data.variantName || null,
      bomMode: data.bomMode || 'INDEPENDENT',
      scalingFactor: parseFloat(data.scalingFactor) || 1.0,
      version: data.version || 'v1.0',
      status: 'DRAFT', // DRAFT | SUBMITTED | APPROVED | ARCHIVED
      yieldQuantity: parseFloat(data.yieldQuantity) || 1,
      yieldUom: data.yieldUom || 'PORTION',
      portionCount: parseInt(data.portionCount) || 1,
      prepTimeMinutes: parseInt(data.prepTimeMinutes) || 15,
      cookTimeMinutes: parseInt(data.cookTimeMinutes) || 15,
      instructions: data.instructions || '',
      ingredients: data.ingredients || [], // Array of ingredient line objects
      totalCost: 0,
      costPerPortion: 0,
      costSnapshotAtApproval: null,
      tenantId,
      createdAt: now,
      updatedAt: now
    };

    list.push(newRecipe);
    if (menuReviewStore.isActive()) menuReviewStore.setCollection('recipes', list); else offlineStore.setCollection('recipes', list);
    this._syncToCloud('create', newRecipe);
    return newRecipe;
  }

  /**
   * Update DRAFT Recipe Header & Ingredients
   * Cannot edit directly if already APPROVED 🔒 (Must use createRevision)
   * @param {string} id 
   * @param {Object} updates 
   * @returns {Object}
   */
  updateRecipe(id, updates) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    const idx = list.findIndex(r => r.id === id);
    if (idx === -1) throw new Error(`Recipe ${id} not found.`);

    const current = list[idx];
    if (current.status === 'APPROVED' && updates.status !== 'ARCHIVED') {
      throw new Error('Approved recipes are locked 🔒 and cannot be edited in place. Create a new revision instead.');
    }

    const updated = {
      ...current,
      ...updates,
      updatedAt: new Date().toISOString()
    };

    // Recalculate costs if ingredients or portions changed
    const costAnalysis = this.calculateCost(updated, updated.tenantId);
    updated.totalCost = costAnalysis.totalCost;
    updated.costPerPortion = costAnalysis.costPerPortion;
    updated.ingredients = costAnalysis.lines;

    list[idx] = updated;
    if (menuReviewStore.isActive()) menuReviewStore.setCollection('recipes', list); else offlineStore.setCollection('recipes', list);
    this._syncToCloud('update', updated);
    return updated;
  }

  /**
   * Calculate live recipe cost pulling valuation from Master Inventory
   * Applies Yield Loss (from inventory.standardYieldPercent) & Recipe Wastage cleanly.
   * @param {Object} recipe 
   * @param {string|null} tenantId 
   * @returns {{ totalCost: number, costPerPortion: number, lines: Array<Object> }}
   */
  calculateCost(recipe, tenantId = null) {
    const masterItems = inventoryItemModel.getAllItems(tenantId) || [];
    const rawMasterInv = offlineStore.getCollection('inventory', tenantId) || [];
    const allMasterInv = [...masterItems, ...rawMasterInv];
    const supplierCatalog = offlineStore.getCollection('supplier_catalog', tenantId) || offlineStore.getCollection('supplier_catalogue', tenantId) || [];
    const ingredients = recipe.ingredients || [];
    let totalCost = 0;

    const evaluatedLines = ingredients.map(line => {
      // Find Master Inventory item by canonical itemCode, id, or sku
      const masterItem = allMasterInv.find(i => 
        (i.itemCode && line.inventoryItemCode && String(i.itemCode).toLowerCase() === String(line.inventoryItemCode).toLowerCase()) ||
        (i.sku && line.inventoryItemCode && String(i.sku).toLowerCase() === String(line.inventoryItemCode).toLowerCase()) ||
        (i.id && line.inventoryItemCode && String(i.id).toLowerCase() === String(line.inventoryItemCode).toLowerCase()) ||
        (i.id && line.inventoryItemId && String(i.id).toLowerCase() === String(line.inventoryItemId).toLowerCase())
      );

      let unitCost = masterItem
        ? (parseFloat(masterItem.currentUnitCost || masterItem.weightedAverageCost || masterItem.lastPurchasePrice || masterItem.unitValuation || masterItem.unit_valuation || masterItem.cost) || 0)
        : (parseFloat(line.unitCost) || 0);

      // Fallback 1: Lookup in supplier catalog if master inventory unit valuation is 0
      if (unitCost <= 0 && line.inventoryItemCode && supplierCatalog.length > 0) {
        const catEntry = supplierCatalog.find(c => 
          (c.item_code && String(c.item_code).toUpperCase() === String(line.inventoryItemCode).toUpperCase()) ||
          (c.itemCode && String(c.itemCode).toUpperCase() === String(line.inventoryItemCode).toUpperCase()) ||
          (c.supplier_sku && String(c.supplier_sku).toUpperCase().includes(String(line.inventoryItemCode).toUpperCase()))
        );
        if (catEntry) {
          unitCost = parseFloat(catEntry.current_price || catEntry.last_purchase_price || catEntry.cataloguePrice || catEntry.unit_price || catEntry.unitPrice || 0);
        }
      }

      // Fallback 2: Retain existing line.unitCost entered by user/picker rather than zeroing out
      if (unitCost <= 0 && parseFloat(line.unitCost) > 0) {
        unitCost = parseFloat(line.unitCost);
      }

      const itemType = masterItem ? (masterItem.itemType || masterItem.item_type || 'Raw Material') : (line.itemType || 'Raw Material');
      const itemName = masterItem ? (masterItem.itemName || masterItem.item_name) : (line.inventoryItemName || 'Unknown Ingredient');
      const baseUom = masterItem ? (masterItem.baseUom || masterItem.base_uom || 'KG') : (line.uom || 'KG');

      // 1. Yield Loss Calculation (inventory.standardYieldPercent)
      const stdYieldPct = masterItem ? (parseFloat(masterItem.standardYieldPercent || masterItem.standard_yield_percent) || 100) : 100;
      const yieldFactor = stdYieldPct > 0 ? (stdYieldPct / 100) : 1.0;
      const netQty = parseFloat(line.quantity) || 0;
      const grossQtyFromYield = yieldFactor > 0 ? (netQty / yieldFactor) : netQty;

      // 2. Recipe-level Wastage Allowance
      const recipeWastagePct = parseFloat(line.recipeWastagePercent) || 0;
      const wastageFactor = 1 + (recipeWastagePct / 100);

      // Total Effective Quantity & Line Cost
      const effectiveGrossQty = grossQtyFromYield * wastageFactor;
      const lineCost = effectiveGrossQty * unitCost;

      totalCost += lineCost;

      return {
        ...line,
        inventoryItemName: itemName,
        itemType,
        uom: baseUom,
        unitCost,
        standardYieldPercent: stdYieldPct,
        grossQuantity: parseFloat(effectiveGrossQty.toFixed(4)),
        lineCost: parseFloat(lineCost.toFixed(2))
      };
    });

    const portionCount = parseInt(recipe.portionCount) || 1;
    const costPerPortion = portionCount > 0 ? (totalCost / portionCount) : totalCost;

    return {
      totalCost: parseFloat(totalCost.toFixed(2)),
      costPerPortion: parseFloat(costPerPortion.toFixed(2)),
      lines: evaluatedLines
    };
  }

  /**
   * Validate that all ingredients strictly originate from Master Inventory.
   * Throws error if any free-text ingredient or unconfigured item is present.
   * @param {Array<Object>} ingredients 
   * @param {string|null} tenantId 
   */
  validateIngredientsAgainstInventoryMaster(ingredients = [], tenantId = null) {
    if (!Array.isArray(ingredients)) return;
    const rawMasterInv = offlineStore.getCollection('inventory', tenantId) || [];
    const masterItems = offlineStore.getCollection('inventory_items', tenantId) || [];
    const allInv = [...rawMasterInv, ...masterItems];

    ingredients.forEach(line => {
      const itemCode = line.inventoryItemCode || line.inventory_item_code || line.inventoryItemId || line.id;
      const found = allInv.some(i => 
        (i.itemCode && itemCode && String(i.itemCode).toLowerCase() === String(itemCode).toLowerCase()) ||
        (i.id && itemCode && String(i.id).toLowerCase() === String(itemCode).toLowerCase()) ||
        (i.itemName && line.inventoryItemName && String(i.itemName).toLowerCase() === String(line.inventoryItemName).toLowerCase()) ||
        (i.name && line.inventoryItemName && String(i.name).toLowerCase() === String(line.inventoryItemName).toLowerCase())
      );
      if (!found && line.inventoryItemName) {
        throw new Error(`❌ Ingredient unavailable: "${line.inventoryItemName}" is not configured in Inventory Master. Contact Inventory Manager.`);
      }
    });
  }

  /**
   * Submit DRAFT recipe for Supervisor/Manager approval
   * @param {string} recipeId 
   * @returns {Object}
   */
  submitRecipe(recipeId) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    const recipe = list.find(r => r.id === recipeId);
    if (!recipe) throw new Error(`Recipe ${recipeId} not found.`);
    if (recipe.status === 'APPROVED' || recipe.status === 'PUBLISHED') {
      throw new Error(`Recipe ${recipe.recipeName} is already published.`);
    }

    this.validateIngredientsAgainstInventoryMaster(recipe.ingredients, recipe.tenantId);

    recipe.status = 'SUBMITTED';
    recipe.updatedAt = new Date().toISOString();
    if (menuReviewStore.isActive()) menuReviewStore.setCollection('recipes', list); else offlineStore.setCollection('recipes', list);
    this._syncToCloud('update', recipe);
    return recipe;
  }

  /**
   * Publish an APPROVED recipe (locking revision & updating status to PUBLISHED)
   * @param {string} recipeId 
   * @param {string} approvedBy 
   * @returns {Object}
   */
  publishRecipe(recipeId, approvedBy = 'Manager') {
    const recipe = this.approveRecipe(recipeId, { skipCloudSync: true });
    recipe.status = 'PUBLISHED';
    recipe.approvedBy = approvedBy;
    recipe.publishedAt = new Date().toISOString();
    
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    const idx = list.findIndex(r => r.id === recipeId);
    if (idx !== -1) {
      list[idx] = recipe;
      if (menuReviewStore.isActive()) menuReviewStore.setCollection('recipes', list); else offlineStore.setCollection('recipes', list);
    }
    this._syncToCloud('update', recipe);
    return recipe;
  }

  /**
   * Create a new DRAFT revision from a PUBLISHED recipe (e.g. Rev 1 -> Rev 2)
   * Preserves Rev 1 as immutable historical context.
   * @param {string} publishedRecipeId 
   * @returns {Object}
   */
  createNewRevision(publishedRecipeId) {
    const original = this.getById(publishedRecipeId);
    if (!original) throw new Error(`Original recipe ${publishedRecipeId} not found.`);

    const nextRev = (parseInt(original.revisionNumber || original.revision || 1)) + 1;
    const newRecipe = this.createRecipe({
      ...original,
      id: `rcp-${Math.random().toString(36).substring(2, 9)}`,
      recipeCode: `RCP-${Math.floor(1000 + Math.random() * 9000)}`,
      revisionNumber: nextRev,
      revision: nextRev,
      status: 'DRAFT',
      parentRecipeId: original.id,
      instructions: original.instructions,
      ingredients: (original.ingredients || []).map(i => ({ ...i }))
    });

    return newRecipe;
  }

  /**
   * Approve a Recipe (Locking revision & creating cost snapshot)
   * Link approved recipe back to menuItem.recipeId
   * @param {string} recipeId 
   * @param {Object} options
   * @returns {Object}
   */
  approveRecipe(recipeId, options = {}) {
    const list = (menuReviewStore.isActive() ? menuReviewStore.getCollection('recipes') : offlineStore.getCollection('recipes')) || [];
    const recipe = list.find(r => r.id === recipeId);
    if (!recipe) throw new Error(`Recipe ${recipeId} not found.`);

    // Recalculate final costs & snapshot
    const costAnalysis = this.calculateCost(recipe, recipe.tenantId);
    const now = new Date().toISOString();

    const snapshot = {
      approvedAt: now,
      totalCost: costAnalysis.totalCost,
      costPerPortion: costAnalysis.costPerPortion,
      linesSnapshot: costAnalysis.lines.map(l => ({
        inventoryItemCode: l.inventoryItemCode,
        inventoryItemName: l.inventoryItemName,
        netQuantity: l.quantity,
        grossQuantity: l.grossQuantity,
        uom: l.uom,
        unitCost: l.unitCost,
        lineCost: l.lineCost
      }))
    };

    recipe.status = 'APPROVED';
    recipe.totalCost = costAnalysis.totalCost;
    recipe.costPerPortion = costAnalysis.costPerPortion;
    recipe.ingredients = costAnalysis.lines;
    recipe.costSnapshotAtApproval = snapshot;
    recipe.updatedAt = now;

    // Archive any previous APPROVED recipes for this menuItemId / variantId
    if (recipe.menuItemId) {
      list.forEach(r => {
        if (r.menuItemId === recipe.menuItemId && r.id !== recipe.id && (r.status === 'APPROVED' || r.status === 'PUBLISHED')) {
          if ((!recipe.variantId && !r.variantId) || (recipe.variantId && r.variantId === recipe.variantId)) {
            r.status = 'SUPERSEDED';
            r.updatedAt = now;
          }
        }
      });

      // Update menu item recipe pointer (PD-024)
      const menuList = (menuReviewStore.isActive() ? menuReviewStore.getCollection('kitchen_menu_items') : offlineStore.getCollection('kitchen_menu_items')) || [];
      const menuItem = menuList.find(m => m.id === recipe.menuItemId || m.itemCode === recipe.menuItemCode);
      if (menuItem) {
        menuItem.recipeId = recipe.id;
        menuItem.updatedAt = now;
        if (menuReviewStore.isActive()) menuReviewStore.setCollection('kitchen_menu_items', menuList); else offlineStore.setCollection('kitchen_menu_items', menuList);
        // Sync the updated menu item pointer to Supabase
        if (!menuReviewStore.isActive(recipe.tenantId || null)) kitchenMenuModel._syncToCloud('update', menuItem);
      }
    }

    if (menuReviewStore.isActive()) menuReviewStore.setCollection('recipes', list); else offlineStore.setCollection('recipes', list);
    if (!options.skipCloudSync) {
      this._syncToCloud('update', recipe);
    }
    return recipe;
  }

  /**
   * Spawn a new DRAFT revision from an existing APPROVED recipe (e.g. v1.0 -> v1.1)
   * @param {string} recipeId 
   * @returns {Object}
   */
  createRevision(recipeId) {
    const source = this.getById(recipeId);
    if (!source) throw new Error(`Source recipe ${recipeId} not found.`);

    const currentVerStr = source.version || 'v1.0';
    const match = currentVerStr.match(/v?(\d+)\.(\d+)/);
    let newVersion = 'v1.1';
    if (match) {
      const major = parseInt(match[1]);
      const minor = parseInt(match[2]) + 1;
      newVersion = `v${major}.${minor}`;
    }

    const revisionData = {
      recipeName: `${source.recipeName}`,
      recipeCode: source.recipeCode,
      menuItemId: source.menuItemId,
      menuItemCode: source.menuItemCode,
      version: newVersion,
      yieldQuantity: source.yieldQuantity,
      yieldUom: source.yieldUom,
      portionCount: source.portionCount,
      prepTimeMinutes: source.prepTimeMinutes,
      cookTimeMinutes: source.cookTimeMinutes,
      instructions: source.instructions,
      ingredients: source.ingredients.map(i => ({ ...i, id: `line-${Math.random().toString(36).substring(2, 7)}` })),
      tenantId: source.tenantId
    };

    return this.createRecipe(revisionData);
  }
}

export const recipeModel = new RecipeModel();
