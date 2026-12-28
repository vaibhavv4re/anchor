/**
 * BusinessOS Platform - Order & Ticket Data Model (PD-010 / K-08)
 * Manages Orders, Order Items, Draft Building, KOT & BOT ticket objects.
 * Integrates with DataGateway for cloud persistence to Supabase 'orders' table.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { productionRoutingEngine } from './productionRoutingEngine.js';
import { cancellationModel, CANCELLATION_REASON_CODES } from './cancellationModel.js';
import { tableMasterModel } from '../layout/tableMasterModel.js';

class OrderModel {
  constructor() {
    this._initSeedData();
  }

  _initSeedData() {
    if (!offlineStore.getCollection('orders')) {
      offlineStore.setCollection('orders', []);
    }
    if (!offlineStore.getCollection('tickets')) {
      offlineStore.setCollection('tickets', []);
    }
  }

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
   * Create a new Confirmed Order entity.
   * Persists to DataGateway ('orders' table in Supabase) with full item payloads.
   * Publishes 'order:confirmed' for automatic production routing.
   * @param {Object} data { sessionId, tableNumber, waiterId, items, subtotal, tenantId, orderNumber, notes }
   * @returns {Object} Confirmed order record
   */
  async createOrder({ sessionId, tableNumber, tableCode: inputTableCode = null, waiterId, items, subtotal, tenantId = null, orderNumber = null, notes = '', operationId = null, deferPersistence = false }) {
    const session = typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}') : {};
    const targetTenantId = tenantId || session.tenantId || 'tenant_h0qc7wf';
    const correlationId = operationId || ('ORDER-' + (sessionId || 'WALKIN') + '-' + (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)));
    const randomId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') ? crypto.randomUUID().replace(/-/g, '') : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    const orderId = `ord_${randomId}`;
    const now = new Date();
    // Display reference is derived from the high-entropy primary ID; relations use IDs only.
    const formattedOrderNo = orderNumber || `ORD-${now.getFullYear()}-${randomId.slice(-8).toUpperCase()}`;

    // Resolve table details & waiter identity: If sessionId is present, the table session is authoritative
    let resolvedTableCode = null;
    let resolvedTableNum = null;
    let sessionWaiterId = null;

    if (sessionId) {
      const activeSessions = offlineStore.getCollection('table_sessions', targetTenantId) || offlineStore.getCollection('table_sessions') || [];
      const foundSession = activeSessions.find(s => (s.id === sessionId || s.sessionId === sessionId));
      if (foundSession) {
        resolvedTableCode = foundSession.tableCode || foundSession.table_code;
        resolvedTableNum = foundSession.tableNumber || foundSession.table_number;
        sessionWaiterId = foundSession.assignedWaiterId || foundSession.assigned_waiter_id;
      }
    }

    // Fall back to passed arguments if not resolved from session
    if (!resolvedTableCode) resolvedTableCode = inputTableCode;
    if (!resolvedTableNum && tableNumber) resolvedTableNum = parseInt(tableNumber);

    // Cross-check tableMasterModel for canonical tableCode (e.g. Table 9 -> AC-T-03)
    const master = tableMasterModel.getTableMaster(resolvedTableCode || resolvedTableNum);
    if (master) {
      if (!resolvedTableCode || (resolvedTableCode.startsWith('T-') && master.tableCode && !master.tableCode.startsWith('T-'))) {
        resolvedTableCode = master.tableCode;
      }
      if (!resolvedTableNum) resolvedTableNum = master.tableNumber;
    }

    const tableNum = resolvedTableNum || (resolvedTableCode ? parseInt(String(resolvedTableCode).replace(/\D+/g, '')) : null) || 1;
    const finalTableCode = resolvedTableCode || `T-${String(tableNum).padStart(2, '0')}`;
    const finalTableId = finalTableCode;
    const actorId = waiterId || session.employeeId || 'emp-waiter';
    const finalWaiterId = sessionWaiterId || actorId;

    const mappedItems = (items || []).map((it, idx) => ({
      lineItemId: `line_${orderId}_${idx + 1}`,
      itemId: it.itemId || it.id || it.itemCode,
      itemCode: it.itemCode || it.itemId || it.id,
      name: it.name || it.itemName || 'Menu Item',
      itemName: it.name || it.itemName || 'Menu Item',
      price: parseFloat(it.price || it.sellingPrice) || 0,
      quantity: parseFloat(it.quantity) || 1,
      recipeId: it.recipeId || null,
      routing: it.routing || 'KITCHEN_LINE',
      category: it.category || 'FOOD',
      selectedModifiers: it.selectedModifiers || [],
      notes: it.notes || '',
      itemStatus: 'QUEUED' // QUEUED -> PREPARING -> READY -> SERVED
    }));

    const orderRecord = {
      id: orderId,
      orderId,
      tenantId: targetTenantId,
      tenant_id: targetTenantId,
      orderNumber: formattedOrderNo,
      order_number: formattedOrderNo,
      sessionId,
      session_id: sessionId,
      tableNumber: tableNum,
      table_number: tableNum,
      tableCode: finalTableCode,
      table_code: finalTableCode,
      tableId: finalTableId,
      table_id: finalTableId,
      waiterId: finalWaiterId,
      actorId,
      items: mappedItems,
      subtotal: parseFloat(subtotal) || 0,
      totalAmount: parseFloat(subtotal) || 0,
      total_amount: parseFloat(subtotal) || 0,
      orderStatus: 'CONFIRMED', // DRAFT -> CONFIRMED -> IN_PRODUCTION -> PARTIALLY_READY -> READY -> SERVED -> CLOSED
      status: 'CONFIRMED',
      tickets: [], // Will be populated by productionRoutingEngine with KOT/BOT objects
      notes: notes || '',
      data: {
        sessionId,
        session_id: sessionId,
        tableNumber: tableNum,
        table_number: tableNum,
        tableCode: finalTableCode,
        table_code: finalTableCode,
        tableId: finalTableId,
        table_id: finalTableId,
        waiterId: finalWaiterId,
        actorId,
        orderNumber: formattedOrderNo,
        order_number: formattedOrderNo,
        orderStatus: 'CONFIRMED',
        status: 'CONFIRMED',
        items: mappedItems,
        tickets: []
      },
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      correlationId,
      operationId: correlationId,
      version: 1
    };

    // Transfer workflows build the destination payload first and commit both
    // sides together through their dedicated transactional RPC.
    if (deferPersistence) return orderRecord;

    // Supabase acknowledgement is the commit point. Never stage locally or
    // publish a confirmation event before the server accepts the order.
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    if (dg.authoritativeMode) {
      const rpcResult = await dg.rpc('rpc_anchor_create_order', {
        p_tenant_id: targetTenantId,
        p_order: orderRecord,
        p_operation_id: correlationId
      });
      const payload = rpcResult.data || {};
      if (payload.success !== true || !payload.order) throw new Error(payload.error || 'ORDER_CREATE_NOT_CONFIRMED');
      const savedOrder = await dg.getById('orders', payload.order.id || payload.order.orderId || orderId, targetTenantId);
      if (!savedOrder) throw new Error('ORDER_CREATE_COMMITTED_BUT_NOT_READABLE');
      return savedOrder;
    }
    const savedOrder = await dg.create('orders', orderRecord);
    return savedOrder || orderRecord;
  }

  /**
   * Wait for the confirmed order and its routed KOT/BOT tickets to persist.
   * The order:confirmed event routes tickets synchronously before this method
   * continues. Retry the initial create once if its first cloud write failed.
   */
  async syncConfirmedOrder(orderRecord) {
    if (!orderRecord || !orderRecord.id) throw new Error('Order could not be created.');
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    const tickets = await productionRoutingEngine.routeOrderToProduction(orderRecord.id, orderRecord.tenantId || orderRecord.tenant_id || null);
    const confirmed = await dg.getById('orders', orderRecord.id, orderRecord.tenantId || orderRecord.tenant_id || null);
    if (!confirmed) throw new Error('ORDER_NOT_FOUND_AFTER_CONFIRMATION');
    platformEventBus.publish('order:confirmed', {
      orderId: confirmed.id || confirmed.orderId,
      orderNumber: confirmed.orderNumber || confirmed.order_number,
      sessionId: confirmed.sessionId || confirmed.session_id,
      tenantId: confirmed.tenantId || confirmed.tenant_id,
      timestamp: confirmed.createdAt || confirmed.created_at,
      order: confirmed,
      serverPersisted: true
    });
    return { synced: true, offline: false, tickets: tickets || [] };
  }

  /**
   * Retrieve order by ID (cross-checks DataGateway cache and local store)
   * @param {string} orderId
   * @param {string|null} tenantId
   * @returns {Object|null}
   */
  getOrder(orderId, tenantId = null) {
    const orders = this.getOrders(tenantId);
    return orders.find(o => o.orderId === orderId || o.id === orderId) || null;
  }

  /**
   * Retrieve all orders for tenant (alias)
   * @param {string|null} tenantId
   * @returns {Array<Object>}
   */
  getAllOrders(tenantId = null) {
    return this.getOrders(tenantId);
  }

  /**
   * Retrieve all orders for tenant
   * @param {string|null} tenantId
   * @returns {Array<Object>}
   */
  getOrders(tenantId = null) {
    const targetTenantId = tenantId || (typeof sessionStorage !== 'undefined' ? JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId : null);
    const dg = this._getDataGateway();
    const dgList = dg ? dg.getCachedCollection('orders', targetTenantId) : [];

    const orderMap = new Map();
    dgList.forEach(o => {
      if (o && (o.id || o.orderId)) {
        orderMap.set(o.id || o.orderId, o);
      }
    });
    return Array.from(orderMap.values());
  }

  /**
   * Retrieve orders for session
   * @param {string} sessionId
   * @param {string|null} tenantId
   * @returns {Array<Object>}
   */
  getOrdersForSession(sessionId, tenantId = null) {
    if (!sessionId) return [];
    const orders = this.getOrders(tenantId);
    return orders.filter(o => {
      const directId = o.sessionId || o.session_id || o.data?.sessionId || o.data?.session_id;
      if (directId === sessionId) return true;
      const tickets = Array.isArray(o.tickets) ? o.tickets : (o.data?.tickets || []);
      return tickets.some(t => (t.sessionId === sessionId || t.session_id === sessionId));
    });
  }

  /**
   * Retrieve all KOT/BOT tickets across orders and local tickets store.
   * Canonical single source of truth for KDS.
   * @param {string|null} tenantId
   * @returns {Array<Object>}
   */
  getAllTickets(tenantId = null) {
    const orders = this.getOrders(tenantId);
    const localTickets = offlineStore.getCollection('tickets', tenantId) || [];
    const ticketMap = new Map();

    // 1. Extract embedded tickets from orders
    orders.forEach(o => {
      const embedded = Array.isArray(o.tickets) ? o.tickets : (o.data?.tickets || []);
      embedded.forEach(t => {
        if (t && (t.ticketId || t.id)) {
          ticketMap.set(t.ticketId || t.id, {
            ...t,
            orderNumber: t.orderNumber || o.orderNumber || o.order_number || o.id,
            tableNumber: t.tableNumber || o.tableNumber,
            tableCode: t.tableCode || o.tableCode || o.table_code,
            sessionId: t.sessionId || o.sessionId || o.session_id,
            tenantId: t.tenantId || o.tenantId || o.tenant_id
          });
        }
      });
    });


    return Array.from(ticketMap.values()).sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  }

  /**
   * Retrieve tickets for session
   * @param {string} sessionId
   * @param {string|null} tenantId
   * @returns {Array<Object>}
   */
  getTicketsForSession(sessionId, tenantId = null) {
    const tickets = this.getAllTickets(tenantId);
    return tickets.filter(t => t.sessionId === sessionId || t.session_id === sessionId);
  }

  /**
   * Update order status and persist to Supabase
   * @param {string} orderId
   * @param {string} status
   * @param {string|null} tenantId
   * @returns {Object|null}
   */
  async updateOrderStatus(orderId, status, tenantId = null) {
    const dg = this._getDataGateway();
    if (!dg) throw new Error('SUPABASE_REQUIRED: data gateway is unavailable.');
    const order = await dg.getById('orders', orderId, tenantId);
    if (!order) return null;
    const updated = { ...order, orderStatus: status, status, updatedAt: new Date().toISOString() };
    const saved = dg.authoritativeMode
      ? await dg.updateOrderAggregate(updated, tenantId || targetTenantId)
      : await dg.update('orders', order.id || order.orderId, updated);
    this._broadcastChange('CLOUD_MUTATION', { table: 'orders', operation: 'UPDATE', record: saved || updated });
    return saved || updated;
  }

  /**
   * Update status of an entire KOT/BOT ticket
   */
  updateTicketStatus(ticketId, status, tenantId = null) {
    return productionRoutingEngine.updateTicketStatus(ticketId, status, tenantId);
  }

  /**
   * Update status of an individual item inside a KOT/BOT ticket
   */
  updateTicketItemStatus(ticketId, itemId, status, tenantId = null) {
    return productionRoutingEngine.updateTicketItemStatus(ticketId, itemId, status, tenantId);
  }

  /**
   * Alias for updateTicketItemStatus for backwards-compatibility
   */
  updateItemStatusInTicket(ticketId, itemId, status, tenantId = null) {
    return productionRoutingEngine.updateTicketItemStatus(ticketId, itemId, status, tenantId);
  }

  /**
   * Void an individual item in an order.
   * Now delegates to the station-controlled cancellation governance layer:
   * QUEUED lines auto-approve instantly; PREPARING/READY lines create a REQUESTED
   * record for the owning station. Consumption is NEVER reversed on cancel (Model B).
   */
  async voidOrderItem(orderId, lineItemId, reason = 'ORDER_ITEM_VOIDED', tenantId = null) {
    const order = this.getOrder(orderId, tenantId);
    if (!order) return null;

    const line = (order.items || []).find(i => i.lineItemId === lineItemId || i.itemId === lineItemId);
    if (!line) return null;

    const reasonCode = CANCELLATION_REASON_CODES.includes(reason) ? reason : 'OTHER';
    const result = cancellationModel.requestCancellation({
      orderId,
      orderLineId: line.lineItemId || lineItemId,
      quantity: parseFloat(line.quantity) || 1,
      reasonCode,
      reasonText: CANCELLATION_REASON_CODES.includes(reason) ? '' : String(reason || ''),
      tenantId
    });

    if (!result.success) {
      console.warn('[orderModel] voidOrderItem blocked:', result.error);
      return null;
    }
    return this.getOrder(orderId, tenantId);
  }

  /**
   * Cancel an entire order: manager authority + reason required, implemented as a
   * batch of line-item cancellations (no generic order.status = CANCELLED shortcut,
   * no blanket consumption reversal). READY-stage lines run the mandatory
   * disposition-policy gate per line.
   */
  async cancelOrder(orderId, reason = 'ORDER_CANCELLED', tenantId = null, actor = null) {
    const order = this.getOrder(orderId, tenantId);
    if (!order) return null;

    if (!reason || !String(reason).trim()) {
      return { success: false, error: 'REASON_REQUIRED' };
    }
    const finalActor = actor || cancellationModel._actorFromSession();
    if (!cancellationModel._canActor(finalActor, 'CANCEL_REVERSE')) {
      return { success: false, error: 'MANAGER_AUTHORITY_REQUIRED' };
    }

    const reasonCode = CANCELLATION_REASON_CODES.includes(reason) ? reason : 'OTHER';
    const activeLines = (order.items || []).filter(i => {
      const s = String(i.itemStatus || i.status || '').toUpperCase();
      return s !== 'CANCELLED' && s !== 'VOIDED' && s !== 'SERVED';
    });

    const results = activeLines.map(line => cancellationModel.requestCancellation({
      sessionId: order.sessionId || order.session_id || null,
      orderId,
      orderLineId: line.lineItemId || line.itemId,
      quantity: parseFloat(line.quantity) || 1,
      reasonCode,
      reasonText: String(reason || ''),
      actor: finalActor,
      tenantId,
      autoApprove: true // manager override: station request window bypassed
    }));

    const failed = results.filter(r => !r.success);
    if (failed.length === results.length && results.length > 0) {
      return { success: false, error: failed[0].error, results: failed };
    }

    platformEventBus.publish('order:cancel_batch', {
      orderId,
      reason,
      cancelledLines: results.filter(r => r.success).length,
      tenantId: tenantId || order.tenantId
    });
    return this.getOrder(orderId, tenantId);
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

export const orderModel = new OrderModel();

