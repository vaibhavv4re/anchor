import { attachStandardMetadata } from '../metadata/entityMetadata.js';
import { platformEventBus } from '../events/platformEvents.js';

/**
 * StockTransferRepository domain persistence abstraction.
 *
 * Atomic & Idempotent Paired Ledger Posting Engine (TRANSFER_OUT & TRANSFER_IN).
 * Supports constructor dependency injection (DataGateway, OfflineStore, OfflineJournal, AuditLogger, InventoryRepository, EventBus)
 * while remaining fully backward-compatible with legacy global platform instances.
 */
export class StockTransferRepository {
  constructor(deps = {}) {
    this.dataGateway = deps.dataGateway || null;
    this.offlineStore = deps.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
    this.offlineJournal = deps.offlineJournal || (typeof offlineJournal !== 'undefined' ? offlineJournal : null);
    this.auditLogger = deps.auditLogger || null;
    this.entityMetadata = deps.entityMetadata || { attachStandardMetadata };
    this.inventoryRepository = deps.inventoryRepository || (typeof inventoryRepository !== 'undefined' ? inventoryRepository : null);
    this.eventBus = deps.eventBus || deps.platformEventBus || null;
  }

  _getDataGateway() {
    if (this.dataGateway) return this.dataGateway;
    if (typeof window !== 'undefined' && window.__APP__?.platform?.dataGateway) {
      return window.__APP__.platform.dataGateway;
    }
    return null;
  }

  getAll(tenantId = null) {
    const dg = this._getDataGateway();
    if (dg && typeof dg.getCachedCollection === 'function') {
      return dg.getCachedCollection('stock_transfers', tenantId) || [];
    }
    const store = this.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
    return store ? store.getCollection('stock_transfers', tenantId) || [] : [];
  }

  getByTransferNo(transferNo, tenantId = null) {
    const dg = this._getDataGateway();
    if (dg && typeof dg.getCachedById === 'function') {
      return dg.getCachedById('stock_transfers', transferNo, tenantId);
    }
    return this.getAll(tenantId).find(t => t.transferNo === transferNo || t.id === transferNo) || null;
  }

  getById(id, tenantId = null) {
    const dg = this._getDataGateway();
    if (dg && typeof dg.getCachedById === 'function') {
      return dg.getCachedById('stock_transfers', id, tenantId);
    }
    return this.getAll(tenantId).find(t => t.id === id || t.transferNo === id) || null;
  }

  postTransfer(data, session) {
    const tenantId = session ? session.tenantId : (data.tenantId || '');
    const postingId = data.postingId || ('post-trf-' + Math.random().toString(36).substring(2, 9));
    const store = this.offlineStore || (typeof offlineStore !== 'undefined' ? offlineStore : null);
    const journal = this.offlineJournal || (typeof offlineJournal !== 'undefined' ? offlineJournal : null);
    const invRepo = this.inventoryRepository || (typeof inventoryRepository !== 'undefined' ? inventoryRepository : null);

    const existing = this.getAll(tenantId);
    const alreadyPosted = existing.find(t => t.postingId === postingId || (data.transferNo && t.transferNo === data.transferNo));
    if (alreadyPosted) return { success: true, transfer: alreadyPosted, idempotentRetry: true };

    const fromLoc = data.fromLocationCode;
    const toLoc = data.toLocationCode;
    if (fromLoc === toLoc) return { success: false, error: 'Source and destination locations cannot be identical.' };

    let balanceList = [];
    let ledgerList = [];
    const dg = this._getDataGateway();

    if (dg && typeof dg.getCachedCollection === 'function') {
      balanceList = dg.getCachedCollection('stock_balances', tenantId) || [];
      ledgerList = dg.getCachedCollection('stock_ledger', tenantId) || [];
    } else if (store) {
      balanceList = store.getCollection('stock_balances', tenantId) || [];
      ledgerList = store.getCollection('stock_ledger', tenantId) || [];
    }

    // 1. Negative Stock Enforcement
    for (const line of data.lines) {
      const reqQty = parseFloat(line.quantity) || 0;
      const srcBal = balanceList.find(b => (b.itemCode === line.itemCode || b.item_code === line.itemCode) && (b.locationCode === fromLoc || b.location_code === fromLoc) && (!tenantId || b.tenantId === tenantId || b.tenant_id === tenantId));
      const availQty = srcBal ? (parseFloat(srcBal.quantity) || 0) : 0;
      const masterItem = invRepo ? invRepo.getByCode(line.itemCode, tenantId) : null;
      const allowNeg = masterItem ? !!masterItem.allowNegativeStock : false;

      if (!allowNeg && availQty < reqQty) {
        return { success: false, error: `❌ Insufficient Stock for "${line.itemName || line.itemCode}" at ${fromLoc}. Available: ${availQty.toFixed(2)} ${line.baseUom || 'KG'}, Requested: ${reqQty.toFixed(2)} ${line.baseUom || 'KG'}.` };
      }
    }

    const count = existing.length + 1;
    const trfNo = data.transferNo || `TRF-2026-${String(count).padStart(4, '0')}`;
    const groupId = `GRP-${trfNo}`;

    let trfRecord = {
      id: 'trf-' + Math.random().toString(36).substring(2, 7),
      transferNo: trfNo,
      transactionGroupId: groupId,
      postingId,
      tenantId,
      fromLocationCode: fromLoc,
      toLocationCode: toLoc,
      transferDate: data.transferDate || new Date().toISOString().split('T')[0],
      notes: data.notes || '',
      lines: data.lines || [],
      status: 'COMPLETED',
      postedBy: session ? session.employeeName : 'Inventory Manager',
      postedAt: new Date().toISOString()
    };

    const syncPromises = [];

    // 2. Atomic Paired Ledger Posting: TRANSFER_OUT (-Qty) & TRANSFER_IN (+Qty)
    trfRecord.lines.forEach((line, idx) => {
      const qty = parseFloat(line.quantity) || 0;
      const uom = line.baseUom || 'KG';
      const srcBal = balanceList.find(b => (b.itemCode === line.itemCode || b.item_code === line.itemCode) && (b.locationCode === fromLoc || b.location_code === fromLoc) && (!tenantId || b.tenantId === tenantId || b.tenant_id === tenantId));
      const masterItem = (invRepo ? invRepo.getByCode(line.itemCode, tenantId) : null) || {};
      const unitCost = parseFloat(masterItem.unitValuation) || parseFloat(masterItem.lastPurchasePrice) || parseFloat(srcBal?.unitCost || srcBal?.unit_cost) || parseFloat(line.unitCost) || 0;
      const val = Number((qty * unitCost).toFixed(2));

      // Paired Transactions for Immutable stock_transactions (Supabase / PostgreSQL)
      const outTxn = {
        id: `txn-${postingId}-out-${idx}`,
        tenantId,
        operationId: groupId,
        transactionType: 'TRANSFER_OUT',
        status: 'POSTED',
        referenceType: 'STOCK_TRANSFER',
        referenceId: trfNo,
        referenceLineId: `line-${idx + 1}`,
        itemCode: line.itemCode,
        itemName: line.itemName || masterItem.itemName || line.itemCode,
        locationCode: fromLoc,
        quantity: -qty,
        uom,
        unitCost,
        totalCost: -val,
        performedBy: trfRecord.postedBy,
        occurredAt: new Date().toISOString()
      };

      const inTxn = {
        id: `txn-${postingId}-in-${idx}`,
        tenantId,
        operationId: groupId,
        transactionType: 'TRANSFER_IN',
        status: 'POSTED',
        referenceType: 'STOCK_TRANSFER',
        referenceId: trfNo,
        referenceLineId: `line-${idx + 1}`,
        itemCode: line.itemCode,
        itemName: line.itemName || masterItem.itemName || line.itemCode,
        locationCode: toLoc,
        quantity: qty,
        uom,
        unitCost,
        totalCost: val,
        performedBy: trfRecord.postedBy,
        occurredAt: new Date().toISOString()
      };

      // Paired Ledger for stock_ledger (Local cache / Offline store backward compatibility)
      const outLedger = {
        ledgerId: `LEDGER-${new Date().toISOString().slice(0, 10)}-TRFOUT-${idx + 1}`,
        tenantId,
        transactionType: 'TRANSFER_OUT',
        transactionGroupId: groupId,
        postingId: `${postingId}-out-${idx}`,
        documentNo: trfNo,
        itemCode: line.itemCode,
        locationCode: fromLoc,
        baseQuantity: -qty,
        baseUom: uom,
        unitCost,
        totalValuation: -val,
        postedBy: trfRecord.postedBy,
        timestamp: new Date().toISOString()
      };

      const inLedger = {
        ledgerId: `LEDGER-${new Date().toISOString().slice(0, 10)}-TRFIN-${idx + 1}`,
        tenantId,
        transactionType: 'TRANSFER_IN',
        transactionGroupId: groupId,
        postingId: `${postingId}-in-${idx}`,
        documentNo: trfNo,
        itemCode: line.itemCode,
        locationCode: toLoc,
        baseQuantity: qty,
        baseUom: uom,
        unitCost,
        totalValuation: val,
        postedBy: trfRecord.postedBy,
        timestamp: new Date().toISOString()
      };

      if (dg && typeof dg.create === 'function') {
        syncPromises.push(dg.create('stock_transactions', outTxn, session));
        syncPromises.push(dg.create('stock_transactions', inTxn, session));
      } else {
        ledgerList.push(outLedger);
        ledgerList.push(inLedger);
      }

      if (store) {
        store.appendItem('stock_transactions', outTxn);
        store.appendItem('stock_transactions', inTxn);
      }

      // Update Source Balance
      let srcIdx = balanceList.findIndex(b => (b.itemCode === line.itemCode || b.item_code === line.itemCode) && (b.locationCode === fromLoc || b.location_code === fromLoc) && (!tenantId || b.tenantId === tenantId || b.tenant_id === tenantId));
      if (srcIdx !== -1) {
        const updatedSrc = {
          ...balanceList[srcIdx],
          quantity: Number(((parseFloat(balanceList[srcIdx].quantity) || 0) - qty).toFixed(4)),
          valuation: Math.max(0, Number(((parseFloat(balanceList[srcIdx].valuation) || 0) - val).toFixed(2))),
          lastUpdatedAt: new Date().toISOString()
        };
        if (dg && typeof dg.update === 'function') {
          syncPromises.push(dg.update('stock_balances', balanceList[srcIdx].id || balanceList[srcIdx].itemCode, updatedSrc, session));
        } else {
          balanceList[srcIdx] = updatedSrc;
        }
      }

      // Update Destination Balance
      let dstIdx = balanceList.findIndex(b => (b.itemCode === line.itemCode || b.item_code === line.itemCode) && (b.locationCode === toLoc || b.location_code === toLoc) && (!tenantId || b.tenantId === tenantId || b.tenant_id === tenantId));
      if (dstIdx !== -1) {
        const updatedDst = {
          ...balanceList[dstIdx],
          uom,
          baseUom: uom,
          base_uom: uom,
          quantity: Number(((parseFloat(balanceList[dstIdx].quantity) || 0) + qty).toFixed(4)),
          valuation: Number(((parseFloat(balanceList[dstIdx].valuation) || 0) + val).toFixed(2)),
          lastUpdatedAt: new Date().toISOString()
        };
        if (dg && typeof dg.update === 'function') {
          syncPromises.push(dg.update('stock_balances', balanceList[dstIdx].id || balanceList[dstIdx].itemCode, updatedDst, session));
        } else {
          balanceList[dstIdx] = updatedDst;
        }
      } else {
        const newDst = {
          id: 'sb-' + Math.random().toString(36).substring(2, 9),
          tenantId,
          tenant_id: tenantId,
          itemCode: line.itemCode,
          item_code: line.itemCode,
          locationCode: toLoc,
          location_code: toLoc,
          quantity: qty,
          uom,
          baseUom: uom,
          base_uom: uom,
          unitCost,
          unit_cost: unitCost,
          valuation: val,
          lastUpdatedAt: new Date().toISOString(),
          data: {
            itemCode: line.itemCode,
            locationCode: toLoc,
            uom,
            baseUom: uom,
            quantity: qty,
            unitCost,
            valuation: val,
            tenantId
          }
        };
        if (dg && typeof dg.create === 'function') {
          syncPromises.push(dg.create('stock_balances', newDst, session));
        } else {
          balanceList.push(newDst);
        }
      }
    });

    if (store && balanceList.length > 0) {
      store.setCollection('stock_balances', balanceList);
    }

    if (this.entityMetadata && typeof this.entityMetadata.attachStandardMetadata === 'function') {
      trfRecord = this.entityMetadata.attachStandardMetadata(trfRecord, tenantId, session);
    } else if (typeof attachStandardMetadata === 'function') {
      trfRecord = attachStandardMetadata(trfRecord, tenantId, session);
    }

    if (dg && typeof dg.create === 'function') {
      syncPromises.push(dg.create('stock_transfers', trfRecord, session));
    } else if (store) {
      store.appendItem('stock_transfers', trfRecord);
    }

    // Broadcast Real-time Stock Balance & Transfer Events across all Workspaces
    const bus = this.eventBus || (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform && window.__APP__.platform.eventBus) || platformEventBus;
    if (bus && typeof bus.publish === 'function') {
      bus.publish('stock:balance:updated', { tenantId, transferNo: trfNo, fromLoc, toLoc, lines: trfRecord.lines });
      bus.publish('inventory:updated', { tenantId, transferNo: trfNo });
    }

    const actor = session ? session.employeeName : 'Admin';
    const actionMsg = `Posted Stock Transfer "${trfNo}" from ${fromLoc} to ${toLoc}`;
    if (this.auditLogger && typeof this.auditLogger.log === 'function') {
      this.auditLogger.log(actor, actionMsg, tenantId);
    } else if (typeof logAudit === 'function') {
      logAudit(actor, actionMsg, tenantId);
    }

    trfRecord.syncPromise = Promise.all(syncPromises);

    return { success: true, transfer: trfRecord, syncPromise: trfRecord.syncPromise, idempotentRetry: false };
  }
}

