/**
 * BusinessOS Platform - Automatic Production Routing Engine (PD-010 / K-08)
 * Intercepts order:confirmed events, inspects item routing and production destinations,
 * automatically dispatches KOT (Kitchen) and BOT (Bar) tickets, and persists them inside
 * the canonical Supabase 'orders' document via DataGateway.
 */

import { prodSpecModel, ProductionDestinations } from './prodSpecModel.js';
import { orderModel } from './orderModel.js';
import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { resolvedBomEngine } from './resolvedBomEngine.js';
import { inventoryConsumptionService } from '../inventory/inventoryConsumptionService.js';
import { preparedHoldModel } from './preparedHoldModel.js';

class ProductionRoutingEngine {
  constructor() {
    this._initSubscriber();
  }

  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
  }

  async _getInventoryOperationId(item, tenantId, orderId, lineItemId) {
    const dg = this._getDataGateway();
    const current = item?.inventoryOperationId || item?.inventory_operation_id || null;
    const legacy = `cons_${tenantId}_${orderId}_${lineItemId}`;
    const candidate = current || legacy;
    const operations = await dg.getCollection('stock_operations', tenantId);
    const hasConsumption = (operations || []).some(row =>
      (row.operationId || row.operation_id) === candidate
      && (row.tenantId || row.tenant_id) === tenantId);
    const hasReversal = (operations || []).some(row =>
      (row.operationId || row.operation_id) === `rev_${candidate}`
      && (row.tenantId || row.tenant_id) === tenantId);
    if (current && !hasReversal) return current;
    if (!current && hasConsumption && !hasReversal) return legacy;

    const nonce = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    return `cons_${tenantId}_${orderId}_${lineItemId}_${nonce}`;
  }

  async _commitOrderAggregate(proposedOrder, tenantId = null, baseOrder = null) {
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    if (!dg.authoritativeMode || typeof dg.updateOrderAggregate !== 'function') {
      return dg.update('orders', proposedOrder.id || proposedOrder.orderId, proposedOrder);
    }

    const id = proposedOrder.id || proposedOrder.orderId;
    let base = baseOrder || proposedOrder;
    let candidate = proposedOrder;
    const mergeObject = (baseValue, proposedValue, latestValue) => {
      const merged = { ...(latestValue || {}) };
      Object.keys(proposedValue || {}).forEach(key => {
        if (JSON.stringify(proposedValue[key]) !== JSON.stringify((baseValue || {})[key])) merged[key] = proposedValue[key];
      });
      return merged;
    };
    const mergeLines = (baseLines, proposedLines, latestLines, keyName) => {
      const output = Array.isArray(latestLines) ? latestLines.map(row => ({ ...row })) : [];
      (proposedLines || []).forEach(proposed => {
        const key = proposed && (proposed[keyName] || proposed.id);
        if (!key) return;
        const baseRow = (baseLines || []).find(row => (row[keyName] || row.id) === key);
        const index = output.findIndex(row => (row[keyName] || row.id) === key);
        if (index < 0) { output.push(proposed); return; }
        if (!baseRow) return;
        output[index] = mergeObject(baseRow, proposed, output[index]);
      });
      return output;
    };
    const mergeTickets = (baseTickets, proposedTickets, latestTickets) => {
      const output = Array.isArray(latestTickets) ? latestTickets.map(ticket => ({ ...ticket, items: (ticket.items || []).map(item => ({ ...item })) })) : [];
      (proposedTickets || []).forEach(proposed => {
        const idKey = proposed.ticketId || proposed.id;
        const baseTicket = (baseTickets || []).find(ticket => (ticket.ticketId || ticket.id) === idKey);
        const index = output.findIndex(ticket => (ticket.ticketId || ticket.id) === idKey);
        if (index < 0) { output.push(proposed); return; }
        if (!baseTicket) return;
        const latest = output[index];
        const merged = mergeObject(baseTicket, proposed, latest);
        merged.items = mergeLines(baseTicket.items || [], proposed.items || [], latest.items || [], 'lineItemId');
        output[index] = merged;
      });
      return output;
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await dg.updateOrderAggregate(candidate, tenantId);
      } catch (error) {
        if (!/ORDER_VERSION_CONFLICT/.test(String(error?.message || error)) || attempt === 2) throw error;
        const latest = await dg.getById('orders', id, tenantId);
        if (!latest) throw new Error('ORDER_NOT_FOUND_DURING_CONFLICT_RETRY');
        const baseTickets = Array.isArray(base.tickets) ? base.tickets : (base.data?.tickets || []);
        const proposedTickets = Array.isArray(candidate.tickets) ? candidate.tickets : (candidate.data?.tickets || []);
        const latestTickets = Array.isArray(latest.tickets) ? latest.tickets : (latest.data?.tickets || []);
        const tickets = mergeTickets(baseTickets, proposedTickets, latestTickets);
        const items = mergeLines(base.items || [], candidate.items || [], latest.items || [], 'lineItemId');
        const data = mergeObject(base.data || {}, candidate.data || {}, latest.data || {});
        candidate = {
          ...latest,
          ...mergeObject(base, candidate, latest),
          items,
          tickets,
          data: { ...data, items, tickets },
          version: latest.version || latest.data?.version || 1
        };
        base = latest;
      }
    }
    throw new Error('ORDER_AGGREGATE_UPDATE_RETRY_EXHAUSTED');
  }

  _initSubscriber() {
    // Intercept confirmed orders for automatic ticket splitting & routing
    platformEventBus.subscribe('order:confirmed', (envelope) => {
      const payload = envelope.payload || envelope;
      if (payload.serverPersisted) return;
      this.routeOrderToProduction(payload.orderId || payload.order?.id, payload.tenantId || payload.order?.tenantId)
        .catch(error => console.error('[productionRoutingEngine] Realtime order routing failed:', error));
    });
  }

  /**
   * Route order items to Kitchen (KOT) or Bar (BOT) based on Production Specs and Menu Routing.
   * Persists the generated tickets inside the order record in Supabase.
   * @param {string} orderId
   * @param {string|null} tenantId
   * @returns {Array<Object>} Created tickets
   */
  async routeOrderToProduction(orderId, tenantId = null) {
    const targetTenantId = tenantId || (typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId : null);
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    const order = await dg.getById('orders', orderId, targetTenantId);
    if (!order) throw new Error(`ORDER_NOT_FOUND:${orderId}`);

    const baseOrder = JSON.parse(JSON.stringify(order));
    const existingEmbedded = Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []);
    const hasKot = existingEmbedded.some(ticket => ticket.ticketType === 'KOT');
    const hasBot = existingEmbedded.some(ticket => ticket.ticketType === 'BOT');

    const kitchenItems = [];
    const barItems = [];

    const menuItems = offlineStore.getCollection('kitchen_menu_items', targetTenantId) || [];

    for (const lineItem of (order.items || [])) {
      const itemId = lineItem.itemId || lineItem.itemCode;
      const menuItem = menuItems.find(m => m.id === itemId || m.itemCode === itemId || m.item_code === itemId);
      const spec = prodSpecModel.getProdSpecForItem(itemId);

      const isBar = (lineItem.productionArea === 'BAR' || lineItem.routing === 'BAR_LINE' || lineItem.routing === 'BAR') ||
        (menuItem && (menuItem.productionArea === 'BAR' || menuItem.routing === 'BAR_LINE' || menuItem.routing === 'BAR' || menuItem.category === 'BEVERAGES' || menuItem.category === 'BAR')) ||
        (spec && spec.destination === ProductionDestinations.BAR);

      const stationName = (menuItem ? menuItem.category : null) || spec.stationName || (isBar ? 'Bar Station' : 'Main Kitchen');

      if (isBar) {
        barItems.push({
          ...lineItem,
          lineItemId: lineItem.lineItemId || `line_${orderId}_bar_${barItems.length + 1}`,
          stationName,
          itemStatus: lineItem.itemStatus || 'QUEUED',
          recipeId: lineItem.recipeId || menuItem?.recipeId || null
        });
      } else {
        kitchenItems.push({
          ...lineItem,
          lineItemId: lineItem.lineItemId || `line_${orderId}_kitch_${kitchenItems.length + 1}`,
          stationName,
          itemStatus: lineItem.itemStatus || 'QUEUED',
          recipeId: lineItem.recipeId || menuItem?.recipeId || null
        });
      }
    }

    const createdTickets = [];
    const now = new Date();
    const orderNum = order.orderNumber || order.order_number || order.orderId || order.id;

    // 1. Dispatch KOT (Kitchen Order Ticket) if kitchen items exist
    if (kitchenItems.length > 0 && !hasKot) {
      const kotId = `KOT-${order.id || order.orderId}`;
      const kotTicket = {
        id: kotId,
        ticketId: kotId,
        ticketType: 'KOT',
        orderId: order.orderId || order.id,
        orderNumber: orderNum,
        sessionId: order.sessionId || order.session_id,
        tableNumber: order.tableNumber || 1,
        tableCode: order.tableCode || order.table_code || `T-${order.tableNumber || 1}`,
        waiterId: order.waiterId || 'Staff',
        destination: ProductionDestinations.KITCHEN,
        items: kitchenItems,
        status: 'QUEUED', // QUEUED -> PREPARING -> READY -> SERVED
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        tenantId: order.tenantId || targetTenantId || 'tenant_h0qc7wf',
        correlationId: order.correlationId || null
      };

      createdTickets.push(kotTicket);
    }

    // 2. Dispatch BOT (Bar Order Ticket) if bar items exist
    if (barItems.length > 0 && !hasBot) {
      const botId = `BOT-${order.id || order.orderId}`;
      const botTicket = {
        id: botId,
        ticketId: botId,
        ticketType: 'BOT',
        orderId: order.orderId || order.id,
        orderNumber: orderNum,
        sessionId: order.sessionId || order.session_id,
        tableNumber: order.tableNumber || 1,
        tableCode: order.tableCode || order.table_code || `T-${order.tableNumber || 1}`,
        waiterId: order.waiterId || 'Staff',
        destination: ProductionDestinations.BAR,
        items: barItems,
        status: 'QUEUED', // QUEUED -> PREPARING -> READY -> SERVED
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        tenantId: order.tenantId || targetTenantId || 'tenant_h0qc7wf',
        correlationId: order.correlationId || null
      };

      createdTickets.push(botTicket);
    }

    // 3. Persist complete tickets array inside the order payload in Supabase
    if (createdTickets.length > 0) {
      const existingTickets = Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []);
      order.tickets = [...existingTickets, ...createdTickets];
      order.data = { ...(order.data || {}), tickets: order.tickets };
      order.updatedAt = now.toISOString();

      // Commit the aggregate with optimistic concurrency before any station event.
      const committedOrder = await this._commitOrderAggregate(order, targetTenantId, baseOrder);
      const committedTickets = Array.isArray(committedOrder.tickets) ? committedOrder.tickets : (committedOrder.data?.tickets || []);
      createdTickets.forEach(ticket => platformEventBus.publish(ticket.ticketType === 'BOT' ? 'bot:dispatched' : 'kot:dispatched', ticket));

      // Model B Architecture: stock deduction does NOT occur on order confirmation.
      // Items remain QUEUED; consumption is triggered only after a server-acknowledged READY transition.
    }

    const latestOrder = await dg.getById('orders', orderId, targetTenantId);
    return Array.isArray(latestOrder?.tickets) ? latestOrder.tickets : (latestOrder?.data?.tickets || createdTickets);
  }

  /**
   * Automatically deducts consumed Recipe BOM ingredients from Kitchen/Store stock balances
   * and records SALE_CONSUMPTION ledger entries in real time.
   */
  _deductOrderRecipeBOM(order, tenantId = null) {
    const targetTenantId = tenantId || (typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId : null) || 'tenant_h0qc7wf';
    const stockBalances = offlineStore.getCollection('stock_balances', targetTenantId) || [];
    const stockTxns = offlineStore.getCollection('stock_transactions', targetTenantId) || [];
    const now = new Date().toISOString();
    const dg = this._getDataGateway();

    let balancesChanged = false;

    (order.items || []).forEach(item => {
      // 1. Resolve exact line item BOM via Resolved BOM Engine
      const resolved = resolvedBomEngine.resolveOrderLineBOM(item, targetTenantId);
      
      // 2. Attach immutable resolvedConsumption snapshot on the order line
      item.resolvedConsumption = resolved.consumption;
      item.bomVersionId = resolved.bomVersionId;
      item.variantName = resolved.variantName;

      // 3. Deduct each resolved raw material, prep ingredient, and packaging item
      (resolved.consumption || []).forEach(cLine => {
        const ingCode = String(cLine.inventoryItemCode || '');
        const ingName = cLine.inventoryItemName || ingCode;
        const totalDeductQty = parseFloat(cLine.quantity) || 0;

        if (totalDeductQty > 0 && (ingCode || ingName)) {
          const norm = (s) => String(s || '').toUpperCase().trim().replace(/^(PREP-|RCP-|INV-|ITEM-|MENU-)/, '').replace(/[-_]/g, '');
          const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

          const isMatch = (bal) => {
            const bCode = norm(bal.itemCode || bal.item_code || bal.id);
            const tCode = norm(ingCode);
            if (bCode && tCode) {
              if (bCode === tCode || bCode.includes(tCode) || tCode.includes(bCode)) return true;
            }
            const bName = normName(bal.itemName || bal.inventoryItemName);
            const tName = normName(ingName);
            if (bName && tName && (bName.length > 3 || tName.length > 3)) {
              if (bName === tName || bName.includes(tName) || tName.includes(bName)) return true;
            }
            return false;
          };

            // 1. Find stock balance in Kitchen Store (LOC-886 / LOC-KIT)
            let balIdx = stockBalances.findIndex(s => {
              const loc = String(s.locationCode || s.location_code || '').toUpperCase().trim();
              const isKit = loc === 'LOC-886' || loc === 'LOC-KIT' || loc === 'LOC-901' || loc === 'LOC-KITCHEN' || loc === 'KITCHEN_STORE';
              return isMatch(s) && isKit;
            });

            // 2. If not found in kitchen store, find in any location (e.g. Main Store LOC-805)
            if (balIdx === -1) {
              balIdx = stockBalances.findIndex(s => isMatch(s));
            }

            if (balIdx >= 0) {
              const matchedBal = stockBalances[balIdx];
              const cur = parseFloat(matchedBal.quantity !== undefined ? matchedBal.quantity : (matchedBal.currentStock !== undefined ? matchedBal.currentStock : 0));
              const newQty = Math.max(0, parseFloat((cur - totalDeductQty).toFixed(4)));
              matchedBal.quantity = newQty;
              matchedBal.currentStock = newQty;
              matchedBal.updatedAt = now;

              const unitCost = parseFloat(matchedBal.unit_cost || matchedBal.unitCost || 0);
              if (unitCost > 0) {
                matchedBal.valuation = parseFloat((newQty * unitCost).toFixed(2));
              }
              balancesChanged = true;

              if (dg) {
                dg.update('stock_balances', matchedBal.id || matchedBal.itemCode, matchedBal).catch(e => console.warn('[productionRoutingEngine] Cloud stock_balances update error:', e.message));
              }

              console.log(`[productionRoutingEngine] 📦 Auto-deducted ${totalDeductQty} ${cLine.uom || 'KG'} of ${matchedBal.itemCode || ingCode} (${ingName}) from ${matchedBal.locationCode}. Previous: ${cur}, New: ${newQty}`);

              // Append stock transaction ledger entry
              const txn = {
                id: `txn-sale-${Math.random().toString(36).substring(2, 9)}`,
                referenceNo: order.orderNumber || order.orderId || order.id,
                transactionType: 'SALE_CONSUMPTION',
                itemCode: matchedBal.itemCode || ingCode,
                itemName: ingName,
                locationCode: matchedBal.locationCode || 'LOC-886',
                quantity: -totalDeductQty,
                uom: cLine.uom || 'KG',
                notes: `Order ${order.orderNumber || order.id} BOM deduction for ${item.name || item.itemName}`,
                timestamp: now,
                tenantId: targetTenantId
              };
              stockTxns.unshift(txn);
              if (dg) {
                dg.create('stock_transactions', txn).catch(() => {});
              }
            } else {
              console.warn(`[productionRoutingEngine] ⚠️ No stock balance record found to deduct ${totalDeductQty} ${cLine.uom || 'KG'} for ingredient "${ingName}" (${ingCode})`);
            }
          }
        });
      });

    if (balancesChanged) {
      offlineStore.setCollection('stock_balances', stockBalances);
      offlineStore.setCollection('stock_transactions', stockTxns);

      // Broadcast real-time stock balance updates
      platformEventBus.publish('stock:balance:updated', { tenantId: targetTenantId });
      platformEventBus.publish('inventory:updated', { tenantId: targetTenantId });
      this._broadcastChange('STOCK_BALANCE_UPDATED', { tenantId: targetTenantId });
      console.log(`[productionRoutingEngine] 📦 Auto-deducted inventory BOM for Order ${order.orderNumber || order.id}`);
    }
  }

  /**
   * Cancelled/voided lines are removed from production truth: they never block
   * status aggregation and never accept further station transitions.
   */
  _isRemovedItem(item) {
    const s = String((item && (item.itemStatus || item.status)) || '').toUpperCase();
    return s === 'CANCELLED' || s === 'VOIDED';
  }

  /**
   * Recalculate ticket status based on items status:
   * - All items SERVED => SERVED
   * - All items READY/SERVED => READY
   * - All items PREPARING/READY/SERVED => PREPARING
   * - Otherwise => QUEUED
   * CANCELLED/VOIDED items are excluded (treated as removed, not blockers).
   * @param {Object} ticket
   * @returns {string} Calculated status
   */
  _computeTicketStatus(ticket) {
    const items = (ticket.items || []).filter(i => !this._isRemovedItem(i));
    if (!items.length) {
      const hadItems = (ticket.items || []).length > 0;
      return hadItems ? 'CANCELLED' : (ticket.status || 'QUEUED');
    }

    const allServed = items.every(i => (i.itemStatus || i.status) === 'SERVED');
    if (allServed) return 'SERVED';

    const allReady = items.every(i => (i.itemStatus || i.status) === 'READY' || (i.itemStatus || i.status) === 'SERVED');
    if (allReady) return 'READY';

    // Entire ticket moves to PREPARING only when ALL items are being prepared (or ready/served)
    const allPreparingOrBetter = items.every(i => (i.itemStatus || i.status) === 'PREPARING' || (i.itemStatus || i.status) === 'READY' || (i.itemStatus || i.status) === 'SERVED');
    if (allPreparingOrBetter) return 'PREPARING';

    return 'QUEUED';
  }

  /**
   * Update individual item status inside a ticket.
   * Automatically recalculates the overall ticket status and syncs to Supabase.
   * @param {string} ticketId
   * @param {string|number} lineItemIdOrIndex
   * @param {string} newStatus ('QUEUED'|'PREPARING'|'READY'|'SERVED')
   * @param {string|null} tenantId
   * @returns {Object|null} { ticket, item }
   */
  async updateTicketItemStatus(ticketId, lineItemIdOrIndex, newStatus, tenantId = null) {
    const targetTenantId = tenantId || (typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId : null);
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    const orders = await dg.getCollection('orders', targetTenantId);
    const parent = orders.find(order => (Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || [])).some(t => (t.ticketId || t.id) === ticketId));
    if (!parent) throw new Error(`TICKET_NOT_FOUND:${ticketId}`);
    const order = JSON.parse(JSON.stringify(parent));
    const tickets = Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []);
    const ticket = tickets.find(t => (t.ticketId || t.id) === ticketId);
    const index = (ticket.items || []).findIndex((it, i) => it.lineItemId === lineItemIdOrIndex || it.itemId === lineItemIdOrIndex || i === lineItemIdOrIndex || String(i) === String(lineItemIdOrIndex));
    if (index < 0) throw new Error(`TICKET_ITEM_NOT_FOUND:${lineItemIdOrIndex}`);
    const item = ticket.items[index];
    if (this._isRemovedItem(item)) return { ticket: null, item: null, rejected: 'LINE_REMOVED' };
    const now = new Date().toISOString();
    const prevStatus = item.itemStatus || item.status || 'QUEUED';
    if (newStatus === 'READY' || newStatus === 'SERVED') {
      item.inventoryOperationId = await this._getInventoryOperationId(item, targetTenantId, ticket.orderId || order.id, item.lineItemId || item.itemId);
    }
    item.itemStatus = newStatus; item.status = newStatus;
    if (newStatus === 'READY') item.readyAt = now;
    if (newStatus === 'SERVED') item.servedAt = now;
    ticket.status = this._computeTicketStatus(ticket); ticket.updatedAt = now;
    const orderLine = (order.items || []).find(line => line.lineItemId && line.lineItemId === item.lineItemId);
    if (orderLine && !this._isRemovedItem(orderLine)) { orderLine.itemStatus = newStatus; orderLine.status = newStatus; }
    order.tickets = tickets; order.status = this._computeOrderStatus(order); order.orderStatus = order.status;
    order.data = { ...(order.data || {}), tickets, items: order.items, status: order.status, orderStatus: order.orderStatus };
    order.updatedAt = now;

    // Persist the operational state first. Follow-on inventory work is separately
    // idempotent and must never make a saved KDS/BDS transition appear unsaved.
    await this._commitOrderAggregate(order, targetTenantId, parent);
    const updatedItem = { ...item, prevStatus };
    this._broadcastChange('TICKET_ITEM_UPDATE', ticket);
    platformEventBus.publish('ticket:item_status_changed', { ticketId, lineItemId: lineItemIdOrIndex, itemStatus: newStatus, item: updatedItem, ticket, serverPersisted: true });
    platformEventBus.publish('ticket:status_changed', { ticketId, status: ticket.status, ticket, serverPersisted: true });

    const isBar = ticket.ticketType === 'BOT' || ticket.destination === 'BAR';
    const actor = isBar ? 'Bartender' : 'Chef';
    const inventoryErrors = [];
    try {
      if (newStatus === 'READY' || newStatus === 'SERVED') {
        if (item.fulfilledByHoldId) {
          const result = await preparedHoldModel.confirmReuseOnReady(item.fulfilledByHoldId, { orderId: ticket.orderId || order.id, orderLineId: item.lineItemId || item.itemId, ticketId, actor: { id: actor } }, targetTenantId);
          if (result?.success === false) throw new Error(result.error || 'PREPARED_HOLD_REUSE_FAILED');
        } else {
          const result = await inventoryConsumptionService.consumeForOrderLine({ tenantId: targetTenantId, orderId: ticket.orderId || order.id, orderLineId: item.lineItemId || item.itemId, item: updatedItem, occurredAt: now, performedBy: actor, operationId: item.inventoryOperationId });
          if (result?.success === false) throw new Error(result.error || 'INVENTORY_CONSUMPTION_FAILED');
        }
      } else if (newStatus === 'PREPARING') {
        const result = await inventoryConsumptionService.reverseConsumptionForOrderLine({ tenantId: targetTenantId, orderId: ticket.orderId || order.id, orderLineId: item.lineItemId || item.itemId, reason: isBar ? 'BDS_UNDO_READY' : 'KDS_UNDO_READY', occurredAt: now, performedBy: actor, originalOperationId: item.inventoryOperationId });
        if (result?.success === false) throw new Error(result.error || 'INVENTORY_REVERSAL_FAILED');
      }
    } catch (error) {
      inventoryErrors.push(error.message || String(error));
      console.error('[productionRoutingEngine] Ticket state saved but inventory follow-up failed:', error);
    }
    return { ticket, item: updatedItem, inventoryErrors };
  }

  /**
   * Update KOT/BOT ticket status across all stores and Supabase.
   * Also cascades the status to all items inside the ticket.
   * @param {string} ticketId
   * @param {string} newStatus ('QUEUED'|'PREPARING'|'READY'|'SERVED')
   * @param {string|null} tenantId
   * @returns {Object|null}
   */
  async updateTicketStatus(ticketId, newStatus, tenantId = null) {
    const targetTenantId = tenantId || (typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId : null);
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    const orders = await dg.getCollection('orders', targetTenantId);
    const parent = orders.find(order => (Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || [])).some(t => (t.ticketId || t.id) === ticketId));
    if (!parent) throw new Error(`TICKET_NOT_FOUND:${ticketId}`);
    const order = JSON.parse(JSON.stringify(parent));
    const tickets = Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []);
    const ticket = tickets.find(t => (t.ticketId || t.id) === ticketId);
    const now = new Date().toISOString();
    const toDeduct = [], toReverse = [], toReuse = [];
    for (const item of (ticket.items || [])) {
      if (this._isRemovedItem(item)) continue;
      if (newStatus === 'READY' || newStatus === 'SERVED') {
        item.inventoryOperationId = await this._getInventoryOperationId(item, targetTenantId, ticket.orderId || order.id, item.lineItemId || item.itemId);
      }
      item.itemStatus = newStatus; item.status = newStatus;
      if (newStatus === 'READY') item.readyAt = now;
      if (newStatus === 'SERVED') item.servedAt = now;
      if (newStatus === 'READY' || newStatus === 'SERVED') (item.fulfilledByHoldId ? toReuse : toDeduct).push({ ...item });
      if (newStatus === 'PREPARING') toReverse.push({ ...item });
    }
    ticket.status = this._computeTicketStatus(ticket); ticket.updatedAt = now;
    (order.items || []).forEach(line => {
      const ticketLine = (ticket.items || []).find(item => item.lineItemId && item.lineItemId === line.lineItemId);
      if (ticketLine && !this._isRemovedItem(line)) { line.itemStatus = newStatus; line.status = newStatus; }
    });
    order.tickets = tickets; order.status = this._computeOrderStatus(order); order.orderStatus = order.status;
    order.data = { ...(order.data || {}), tickets, items: order.items, status: order.status, orderStatus: order.orderStatus };
    order.updatedAt = now;

    await this._commitOrderAggregate(order, targetTenantId, parent);
    this._broadcastChange('TICKET_ITEM_UPDATE', ticket);
    platformEventBus.publish('ticket:status_changed', { ticketId, status: ticket.status, ticket, serverPersisted: true });

    const isBar = ticket.ticketType === 'BOT' || ticket.destination === 'BAR';
    const actor = isBar ? 'Bartender' : 'Chef';
    const inventoryErrors = [];
    for (const item of toDeduct) {
      try {
        const result = await inventoryConsumptionService.consumeForOrderLine({ tenantId: targetTenantId, orderId: ticket.orderId || order.id, orderLineId: item.lineItemId || item.itemId, item, occurredAt: now, performedBy: actor, operationId: item.inventoryOperationId });
        if (result?.success === false) throw new Error(result.error || 'INVENTORY_CONSUMPTION_FAILED');
      } catch (error) { inventoryErrors.push(error.message || String(error)); }
    }
    for (const item of toReuse) {
      try {
        const result = await preparedHoldModel.confirmReuseOnReady(item.fulfilledByHoldId, { orderId: ticket.orderId || order.id, orderLineId: item.lineItemId || item.itemId, ticketId, actor: { id: actor } }, targetTenantId);
        if (result?.success === false) throw new Error(result.error || 'PREPARED_HOLD_REUSE_FAILED');
      } catch (error) { inventoryErrors.push(error.message || String(error)); }
    }
    for (const item of toReverse) {
      try {
        const result = await inventoryConsumptionService.reverseConsumptionForOrderLine({ tenantId: targetTenantId, orderId: ticket.orderId || order.id, orderLineId: item.lineItemId || item.itemId, reason: isBar ? 'BDS_UNDO_READY' : 'KDS_UNDO_READY', occurredAt: now, performedBy: actor, originalOperationId: item.inventoryOperationId });
        if (result?.success === false) throw new Error(result.error || 'INVENTORY_REVERSAL_FAILED');
      } catch (error) { inventoryErrors.push(error.message || String(error)); }
    }
    if (inventoryErrors.length) console.error('[productionRoutingEngine] Ticket state saved but inventory follow-up failed:', inventoryErrors);
    return { ticket, inventoryErrors };
  }

  // NOTE: _computeTicketStatus is defined once (above, ~line 303) and enforces the
  // ALL-items gate: the ticket only promotes to PREPARING when every remaining item
  // is PREPARING/READY/SERVED, and to READY only when every item is READY/SERVED.
  // A previous duplicate definition here used ANY-rule (some(...)) and shadowed that
  // method, causing a single-item KDS/BOS action to move the whole ticket. Removed.
  _computeOrderStatus(order) {
    const rawItems = (order?.items && order.items.length > 0)
      ? order.items
      : (order?.tickets || []).flatMap(t => t.items || []);
    const allItems = rawItems.filter(it => !this._isRemovedItem(it));

    if (!allItems.length) {
      if (rawItems.length) return 'CANCELLED';
      return order?.status || order?.orderStatus || 'CONFIRMED';
    }
    const statuses = allItems.map(it => it.itemStatus || it.status || 'QUEUED');
    if (statuses.every(s => s === 'SERVED')) return 'SERVED';
    if (statuses.every(s => s === 'READY' || s === 'SERVED')) return 'READY';
    if (statuses.some(s => s === 'READY' || s === 'SERVED')) return 'PARTIALLY_READY';
    if (statuses.some(s => s === 'PREPARING')) return 'IN_PRODUCTION';
    return 'CONFIRMED';
  }

  _broadcastChange(type, data) {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel('anchor_restaurantos_realtime');
        bc.postMessage({ type, record: data, timestamp: Date.now() });
        bc.close();
      } catch (_) {}
    }
  }
}

export const productionRoutingEngine = new ProductionRoutingEngine();

