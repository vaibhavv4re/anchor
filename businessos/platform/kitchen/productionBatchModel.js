/**
 * BusinessOS Platform - Kitchen Production Batch & Recipe Revision Model (F6.1)
 * Manages Kitchen Production Batches (BATCH-2026-XXXX).
 * Calculates Production Yield % & Actual Cost per Usable Portion:
 *   Yield % = (Actual Portions Produced / Planned Portions) * 100
 *   Planned Cost per Portion = Planned BOM Cost / Planned Portions
 *   Actual Cost per Usable Portion = Actual Ingredients Cost / Actual Portions Produced
 *   Unit Cost Leakage = Actual Cost per Portion - Planned Cost per Portion
 * Posts ACTUAL_CONSUMPTION movements to inventoryMovementModel.js.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { recipeModel } from './recipeModel.js';
import { inventoryItemModel } from '../inventory/inventoryItemModel.js';
import { inventoryMovementModel } from '../inventory/inventoryMovementModel.js';
import { inventoryProjectionService } from '../inventory/inventoryProjectionService.js';

class ProductionBatchModel {
  constructor() {
    this._initSeedBatches();
  }

  _initSeedBatches() {
    // Ensure the collection exists, but do NOT seed fabricated batches.
    // The Prep & Production panel shows a real empty state until operators create batches.
    if (!offlineStore.getCollection('production_batches')) {
      offlineStore.setCollection('production_batches', []);
    }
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

  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway;
    }
    return null;
  }

  // Fire-and-forget write-through to the cloud production_batches table.
  // offlineStore remains the synchronous local cache; DataGateway owns the
  // offline queue/retry so a batch created on one screen reaches every other.
  _mirrorCreate(record) {
    const dg = this._getDataGateway();
    if (!dg || typeof dg.create !== 'function') return;
    Promise.resolve(dg.create('production_batches', record)).catch(e =>
      console.warn('[productionBatchModel] cloud create mirror failed:', e.message));
  }

  _mirrorUpdate(record) {
    const dg = this._getDataGateway();
    if (!dg || typeof dg.update !== 'function' || !record || !record.id) return;
    Promise.resolve(dg.update('production_batches', record.id, record)).catch(e =>
      console.warn('[productionBatchModel] cloud update mirror failed:', e.message));
  }

  /**
   * 1. Create Planned Production Batch
   */
  createProductionBatch({
    recipeId,
    plannedPortions = 50,
    station = 'Curry Station',
    sourceLocationCode = 'LOC-KITCHEN',
    targetLocationCode = 'LOC-KITCHEN',
    outputItemCode = null,
    outputItemName = null,
    outputUom = 'PORTION',
    plannedBy = 'Head Chef',
    tenantId = null
  }) {
    const targetTenantId = this._getTenantId(tenantId);
    const batches = offlineStore.getCollection('production_batches') || [];
    const recipe = recipeModel.getById(recipeId) || recipeModel.getAllRecipes(targetTenantId)[0];
    let rawIngredients = (recipe && Array.isArray(recipe.ingredients) && recipe.ingredients.length)
      ? recipe.ingredients
      : [];
    if (recipe && rawIngredients.length === 0) {
      const allRi = offlineStore.getCollection('recipe_ingredients', targetTenantId) || [];
      rawIngredients = allRi.filter(ri => String(ri.recipeId || ri.recipe_id || '') === String(recipe.id));
    }

    const batchId = `BATCH-${new Date().getFullYear()}-${String(1001 + batches.length).padStart(4, '0')}`;
    let totalPlannedBomCost = 0;
    const plannedIngredients = [];

    rawIngredients.forEach(ing => {
      const itemCode = String(ing.inventoryItemCode || ing.inventory_item_code || ing.inventoryItemId || ing.ingredientId || '');
      if (!itemCode) return;
      const itemMaster = inventoryItemModel.getItemById(itemCode, targetTenantId);
      const baseUnit = ing.uom || ing.baseUom || (itemMaster ? (itemMaster.baseUom || itemMaster.baseUnit) : 'KG') || 'KG';
      const perPortionQty = parseFloat(ing.quantity || ing.qty) || 0;
      const totalPlannedQty = Math.round(perPortionQty * plannedPortions * 10000) / 10000;
      const wac = parseFloat(ing.unitCost ?? ing.unit_cost_snapshot) || inventoryProjectionService.getWeightedAverageCost(itemCode, targetTenantId) || 0;
      const lineCost = Math.round(totalPlannedQty * wac * 100) / 100;
      totalPlannedBomCost += lineCost;

      plannedIngredients.push({
        inventoryItemId: itemCode,
        inventoryItemCode: itemCode,
        name: ing.inventoryItemName || ing.inventory_item_name || ing.name || (itemMaster ? (itemMaster.itemName || itemMaster.name) : itemCode),
        plannedQty: totalPlannedQty,
        unit: baseUnit,
        weightedAverageCost: wac,
        lineCost
      });
    });

    const plannedCostPerPortion = plannedPortions > 0 ? Math.round((totalPlannedBomCost / plannedPortions) * 100) / 100 : 0;

    const record = {
      id: batchId,
      batchNumber: batchId,
      recipeId: recipe ? recipe.id : recipeId,
      recipeName: recipe ? (recipe.recipeName || recipe.recipe_name || recipe.name) : 'Batch Recipe',
      station,
      sourceLocationCode: String(sourceLocationCode || 'LOC-KITCHEN').toUpperCase(),
      targetLocationCode: String(targetLocationCode || 'LOC-KITCHEN').toUpperCase(),
      outputItemCode: outputItemCode ? String(outputItemCode).trim() : null,
      outputItemName: outputItemName || null,
      outputUom: outputUom || 'PORTION',
      status: 'PLANNED',
      plannedPortions: parseFloat(plannedPortions) || 50,
      actualPortionsProduced: 0,
      yieldPercent: 0,
      plannedCostPerPortion,
      actualCostPerPortion: 0,
      unitCostLeakage: 0,
      totalYieldLeakageValue: 0,
      plannedIngredients,
      plannedBy,
      completedBy: null,
      tenantId: targetTenantId,
      createdAt: new Date().toISOString()
    };

    batches.unshift(record);
    offlineStore.setCollection('production_batches', batches);
    this._mirrorCreate(record);
    platformEventBus.publish('kitchen:batch:created', record);
    return record;
  }

  /**
   * 2. Complete Production Batch & Calculate Yield % and Leakage
   * Posts ACTUAL_CONSUMPTION movements to inventoryMovementModel.js.
   */
  completeProductionBatch({ batchId, actualPortionsProduced, actualIngredientsUsed = [], chefName = 'Chef Suresh', notes = '', tenantId = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const batches = offlineStore.getCollection('production_batches') || [];

    const batch = batches.find(b => b.id === batchId || b.batchNumber === batchId);
    if (!batch) throw new Error(`Production batch ${batchId} not found`);

    const actualProduced = parseInt(actualPortionsProduced) || batch.plannedPortions;
    const yieldPercent = Math.round((actualProduced / Math.max(1, batch.plannedPortions)) * 1000) / 10;

    let totalActualIngredientCost = 0;
    const processedActualIngredients = [];

    // Process actual ingredient consumption
    batch.plannedIngredients.forEach(ping => {
      const userActualInput = actualIngredientsUsed.find(a => a.inventoryItemId === ping.inventoryItemId);
      const actualQty = userActualInput ? parseFloat(userActualInput.actualQty) : (ping.plannedQty * (100 / Math.max(1, yieldPercent)));
      const wac = inventoryProjectionService.getWeightedAverageCost(ping.inventoryItemId, targetTenantId);
      const lineCost = Math.round(actualQty * wac * 100) / 100;
      totalActualIngredientCost += lineCost;

      // Post ACTUAL_CONSUMPTION movement to inventoryMovementModel
      const movement = inventoryMovementModel.recordMovement({
        inventoryItemId: ping.inventoryItemId,
        movementType: 'ACTUAL_CONSUMPTION',
        quantity: actualQty,
        unit: ping.unit,
        unitCost: wac,
        sourceType: 'KITCHEN_BATCH',
        sourceId: batch.id,
        operationId: `inv-batch-${batch.id}-${ping.inventoryItemId}`,
        performedBy: chefName,
        notes: `Kitchen batch production for ${batch.recipeName} (${actualProduced} portions produced)`,
        tenantId: targetTenantId
      });

      processedActualIngredients.push({
        inventoryItemId: ping.inventoryItemId,
        name: ping.name,
        plannedQty: ping.plannedQty,
        actualQty,
        unit: ping.unit,
        unitCost: wac,
        lineCost,
        movementId: movement ? movement.movementId : null
      });
    });

    const actualCostPerPortion = actualProduced > 0 ? Math.round((totalActualIngredientCost / actualProduced) * 100) / 100 : 0;
    const unitCostLeakage = Math.round((actualCostPerPortion - batch.plannedCostPerPortion) * 100) / 100;
    const totalYieldLeakageValue = Math.round(unitCostLeakage * actualProduced * 100) / 100;

    batch.status = 'COMPLETED';
    batch.actualPortionsProduced = actualProduced;
    batch.yieldPercent = yieldPercent;
    batch.actualCostPerPortion = actualCostPerPortion;
    batch.unitCostLeakage = unitCostLeakage;
    batch.totalYieldLeakageValue = totalYieldLeakageValue;
    batch.actualIngredients = processedActualIngredients;
    batch.completedBy = chefName;
    batch.completedAt = new Date().toISOString();

    offlineStore.setCollection('production_batches', batches);
    const dg = this._getDataGateway();
    if (dg && dg.cloudAdapter && typeof dg.cloudAdapter._request === 'function') {
      Promise.resolve(
        dg.cloudAdapter._request('POST', `/api/production/batches/${encodeURIComponent(batch.id)}/complete`, {
          batchNumber: batch.batchNumber,
          sourceLocationCode: batch.sourceLocationCode || 'LOC-KITCHEN',
          targetLocationCode: batch.targetLocationCode || 'LOC-KITCHEN',
          outputItemCode: batch.outputItemCode || null,
          outputItemName: batch.outputItemName || null,
          outputUom: batch.outputUom || 'PORTION',
          actualPortionsProduced: actualProduced,
          actualOutputQty: actualProduced,
          ingredientsConsumed: processedActualIngredients.map(pi => ({
            itemCode: pi.inventoryItemId,
            itemName: pi.name,
            quantity: pi.actualQty,
            uom: pi.unit
          })),
          batch
        })
      ).then(async () => {
        if (typeof dg.getCollection === 'function') {
          await dg.getCollection('stock_balances', targetTenantId).catch(() => {});
        }
      }).catch(e => console.warn('[productionBatchModel] LAN batch completion failed:', e.message));
    } else {
      this._mirrorUpdate(batch);
    }
    platformEventBus.publish('kitchen:batch:completed', batch);
    return batch;
  }

  getAllBatches(tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const store = offlineStore.getCollection('production_batches') || [];
    return store.filter(b => !targetTenantId || b.tenantId === targetTenantId || b.tenant_id === targetTenantId);
  }
}

export const productionBatchModel = new ProductionBatchModel();
