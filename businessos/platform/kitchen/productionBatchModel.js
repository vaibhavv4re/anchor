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
   * In LAN mode, posts atomically to PostgreSQL via POST /api/production/batches/:id/complete
   * before marking the batch COMPLETED locally.
   */
  async completeProductionBatch({ batchId, actualPortionsProduced, actualIngredientsUsed = [], chefName = 'Chef Suresh', notes = '', tenantId = null, allowZeroMovements = false }) {
    const targetTenantId = this._getTenantId(tenantId);
    const batches = offlineStore.getCollection('production_batches') || [];

    const batch = batches.find(b => b.id === batchId || b.batchNumber === batchId);
    if (!batch) throw new Error(`Production batch ${batchId} not found`);

    const plannedPortions = Number(batch.plannedPortions);
    if (!Number.isFinite(plannedPortions) || plannedPortions <= 0) {
      throw new Error('Planned portions must be greater than zero');
    }

    const rawActual = (actualPortionsProduced === undefined || actualPortionsProduced === null || actualPortionsProduced === '')
      ? plannedPortions
      : Number(actualPortionsProduced);
    if (!Number.isFinite(rawActual) || rawActual <= 0) {
      throw new Error('Actual portions produced must be a positive number');
    }
    const actualProduced = Math.round(rawActual * 1000) / 1000;
    const outputRatio = actualProduced / plannedPortions;
    const yieldPercent = Math.round(outputRatio * 1000) / 10;

    let totalActualIngredientCost = 0;
    const processedActualIngredients = [];

    // Process actual ingredient consumption (explicit measured input or proportional to actual output ratio)
    (batch.plannedIngredients || []).forEach(ping => {
      const userActualInput = actualIngredientsUsed.find(a => a.inventoryItemId === ping.inventoryItemId);
      let rawQty;
      if (userActualInput && userActualInput.actualQty !== undefined && userActualInput.actualQty !== null && userActualInput.actualQty !== '') {
        rawQty = Number(userActualInput.actualQty);
        if (!Number.isFinite(rawQty) || rawQty < 0) {
          throw new Error(`Invalid actual quantity for ingredient ${ping.name || ping.inventoryItemId}`);
        }
      } else {
        rawQty = Number(ping.plannedQty || 0) * outputRatio;
      }
      const actualQty = Math.round(rawQty * 10000) / 10000;
      const wac = inventoryProjectionService.getWeightedAverageCost(ping.inventoryItemId, targetTenantId);
      const lineCost = Math.round(actualQty * wac * 100) / 100;
      totalActualIngredientCost += lineCost;

      processedActualIngredients.push({
        inventoryItemId: ping.inventoryItemId,
        name: ping.name,
        plannedQty: ping.plannedQty,
        actualQty,
        unit: ping.unit,
        unitCost: wac,
        lineCost,
        movementId: null
      });
    });

    const actualCostPerPortion = actualProduced > 0 ? Math.round((totalActualIngredientCost / actualProduced) * 100) / 100 : 0;
    const unitCostLeakage = Math.round((actualCostPerPortion - (batch.plannedCostPerPortion || 0)) * 100) / 100;
    const totalYieldLeakageValue = Math.round(unitCostLeakage * actualProduced * 100) / 100;

    const completedSnapshot = {
      ...batch,
      status: 'COMPLETED',
      actualPortionsProduced: actualProduced,
      yieldPercent,
      actualCostPerPortion,
      unitCostLeakage,
      totalYieldLeakageValue,
      actualIngredients: processedActualIngredients,
      completedBy: chefName,
      completedAt: new Date().toISOString(),
      notes: notes || batch.notes || ''
    };

    const dg = this._getDataGateway();
    if (dg && dg.cloudAdapter && typeof dg.cloudAdapter._request === 'function') {
      const response = await dg.cloudAdapter._request('POST', `/api/production/batches/${encodeURIComponent(batch.id)}/complete`, {
        batchNumber: batch.batchNumber,
        sourceLocationCode: batch.sourceLocationCode || 'LOC-KITCHEN',
        targetLocationCode: batch.targetLocationCode || 'LOC-KITCHEN',
        outputItemCode: batch.outputItemCode || null,
        outputItemName: batch.outputItemName || null,
        outputUom: batch.outputUom || 'PORTION',
        actualPortionsProduced: actualProduced,
        actualOutputQty: actualProduced,
        allowZeroMovements: Boolean(allowZeroMovements),
        ingredientsConsumed: processedActualIngredients.map(pi => ({
          itemCode: pi.inventoryItemId,
          itemName: pi.name,
          quantity: pi.actualQty,
          uom: pi.unit
        })),
        batch: completedSnapshot
      });
      const authoritativeBatch = (response && response.batch) ? { ...completedSnapshot, ...response.batch } : completedSnapshot;
      const idx = batches.findIndex(b => b.id === batch.id || b.batchNumber === batch.batchNumber);
      if (idx >= 0) batches[idx] = authoritativeBatch;
      offlineStore.setCollection('production_batches', batches);
      if (typeof dg.getCollection === 'function') {
        await dg.getCollection('stock_balances', targetTenantId).catch(() => {});
      }
      platformEventBus.publish('kitchen:batch:completed', authoritativeBatch);
      return authoritativeBatch;
    }

    // Offline / non-LAN fallback
    processedActualIngredients.forEach(pi => {
      const movement = inventoryMovementModel.recordMovement({
        inventoryItemId: pi.inventoryItemId,
        movementType: 'ACTUAL_CONSUMPTION',
        quantity: pi.actualQty,
        unit: pi.unit,
        unitCost: pi.unitCost,
        sourceType: 'KITCHEN_BATCH',
        sourceId: batch.id,
        operationId: `inv-batch-${batch.id}-${pi.inventoryItemId}`,
        performedBy: chefName,
        notes: `Kitchen batch production for ${batch.recipeName} (${actualProduced} portions produced)`,
        tenantId: targetTenantId
      });
      pi.movementId = movement ? movement.movementId : null;
    });

    Object.assign(batch, completedSnapshot);
    offlineStore.setCollection('production_batches', batches);
    this._mirrorUpdate(batch);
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
