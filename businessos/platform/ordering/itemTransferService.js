/**
 * Waiter item transfer workflow.
 * First release deliberately supports QUEUED lines only: once production starts,
 * the station-controlled cancellation/adjustment workflow must be used instead.
 */
import { orderModel } from './orderModel.js';
import { sessionModel } from '../session/sessionModel.js';
import { offlineStore } from '../offline_store/offlineStore.js';
import { sessionAuditModel } from '../session/sessionAuditModel.js';
import { sessionProjectionService } from '../session/sessionProjectionService.js';
import { platformEventBus } from '../events/platformEvents.js';
import { tableMasterModel } from '../layout/tableMasterModel.js';
import { tableStateMachine, PhysicalTableStates } from '../table_state/tableStateMachine.js';

class ItemTransferService {
  _operationId(key) {
    const storageKey = 'anchor:pending-transfer:' + key;
    if (typeof sessionStorage !== 'undefined') {
      let value = sessionStorage.getItem(storageKey);
      if (!value) { value = 'XFER-' + (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)); sessionStorage.setItem(storageKey, value); }
      return value;
    }
    return 'XFER-' + Math.random().toString(36).slice(2);
  }

  _clearOperationId(key) {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('anchor:pending-transfer:' + key);
  }

  _tenantId(value = null) {
    if (value) return value;
    try { return JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId || 'tenant_h0qc7wf'; }
    catch (_) { return 'tenant_h0qc7wf'; }
  }

  async _persistOrder(order, tenantId) {
    const orders = offlineStore.getCollection('orders', tenantId) || [];
    const index = orders.findIndex(o => (o.id || o.orderId) === (order.id || order.orderId));
    if (index >= 0) orders[index] = order;
    else orders.push(order);
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    if (dg?.authoritativeMode) return await dg.updateOrderAggregate(order, tenantId);
    offlineStore.setCollection('orders', orders);
    if (dg?.update) await dg.update('orders', order.id || order.orderId, order);
    return order;
  }

  async _syncSourceTicket(order, ticket, lineId, now) {
    const updateTicket = (candidate) => {
      if (!candidate || !Array.isArray(candidate.items)) return;
      const line = candidate.items.find(item => item.lineItemId === lineId);
      if (!line) return;
      line.itemStatus = 'CANCELLED';
      line.status = 'CANCELLED';
      line.transferStatus = 'TRANSFERRED_OUT';
      line.transferredAt = now;
      line.transferredToSessionId = this._transferDestinationSessionId;
      candidate.status = candidate.items.every(i => ['CANCELLED', 'VOIDED'].includes(String(i.itemStatus || i.status).toUpperCase()))
        ? 'CANCELLED'
        : candidate.status;
      candidate.updatedAt = now;
    };

    updateTicket(ticket);
    const embedded = Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []);
    embedded.forEach(candidate => {
      if ((candidate.ticketId || candidate.id) === (ticket.ticketId || ticket.id)) updateTicket(candidate);
    });
    order.tickets = embedded;
    order.data = { ...(order.data || {}), tickets: embedded, items: order.items };
  }

  /**
   * Move an entire active session to an unoccupied physical table.
   * Session identity and billing history stay intact; linked orders and ticket
   * snapshots are retagged so waiter, KDS/BDS and cashier projections agree.
   */
  async transferSessionToTable({ sessionId, destinationTableId, reason = '', tenantId = null, operationId = null } = {}) {
    const targetTenantId = this._tenantId(tenantId);
    if (!sessionId || !destinationTableId) return { success: false, error: 'TRANSFER_DETAILS_REQUIRED' };
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    const operationKey = `SESSION-${sessionId}-TO-${destinationTableId}`;
    const transferId = operationId || this._operationId(operationKey);
    if (dg?.authoritativeMode) {
      await Promise.all(['table_sessions','orders','tables_master','session_table_transfers'].map(collection => dg.getCollection(collection, targetTenantId)));
      const existingTransfer = (offlineStore.getCollection('session_table_transfers') || []).find(row => row.transferId === transferId || row.transfer_id === transferId);
      if (existingTransfer) {
        const savedSession = await dg.getById('table_sessions', sessionId, targetTenantId);
        return { success: true, transferId, session: savedSession, idempotent: true };
      }
    }
    const sourceSession = dg?.authoritativeMode ? await dg.getById('table_sessions', sessionId, targetTenantId) : sessionModel.getSession(sessionId, targetTenantId);
    if (!sourceSession) return { success: false, error: 'SOURCE_SESSION_NOT_FOUND' };
    if (['CLOSED', 'BILL_GENERATED', 'PAYMENT_RECEIVED'].includes(String(sourceSession.status || '').toUpperCase())
      || ['GENERATED', 'PAID'].includes(String(sourceSession.billStatus || '').toUpperCase())) {
      return { success: false, error: 'SOURCE_SESSION_LOCKED' };
    }

    const destination = tableMasterModel.getTableMaster(destinationTableId);
    if (!destination) return { success: false, error: 'DESTINATION_TABLE_NOT_FOUND' };
    if (destination.tenantId && destination.tenantId !== targetTenantId) {
      return { success: false, error: 'DESTINATION_TENANT_MISMATCH' };
    }
    if (String(sourceSession.tableId || '') === String(destination.id)
      || String(sourceSession.tableCode || '').toLowerCase() === String(destination.tableCode || '').toLowerCase()) {
      return { success: false, error: 'SAME_TABLE' };
    }
    const existingSession = sessionModel.getActiveSessionForTable(destination.id, targetTenantId);
    if (existingSession) return { success: false, error: 'DESTINATION_TABLE_OCCUPIED' };
    const runtime = tableStateMachine.getTableRuntimeState(destination.id, targetTenantId);
    if (runtime.currentState !== PhysicalTableStates.AVAILABLE) {
      return { success: false, error: 'DESTINATION_TABLE_NOT_AVAILABLE' };
    }

    const now = new Date().toISOString();
    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_anchor_transfer_session_table', {
        p_tenant_id: targetTenantId,
        p_session_id: sessionId,
        p_expected_session_version: Number(sourceSession.version || sourceSession.data?.version || 1),
        p_destination_table_number: Number(destination.tableNumber),
        p_destination_table_code: destination.tableCode || null,
        p_destination_table_id: destination.id,
        p_transfer_id: transferId
      });
      const payload = response.data || {};
      if (payload.success !== true || !payload.session) throw new Error(payload.error || 'SESSION_TABLE_TRANSFER_NOT_CONFIRMED');
      await Promise.all(['table_sessions','orders'].map(collection => dg.getCollection(collection, targetTenantId)));
      const savedSession = await dg.getById('table_sessions', sessionId, targetTenantId);
      if (!savedSession) throw new Error('SESSION_TABLE_TRANSFER_COMMITTED_BUT_NOT_READABLE');
      this._clearOperationId(operationKey);
      const previousTable = sourceSession.tableCode || sourceSession.tableNumber;
      const auditMetadata = { transferId, sourceSessionId: sessionId, previousTable, destinationTable: destination.tableCode, destinationTableId: destination.id, reason: String(reason || '').trim() };
      sessionAuditModel.logEvent({ sessionId, tableNumber: destination.tableNumber, eventType: 'SESSION_TABLE_TRANSFERRED', actorRole: 'WAITER', description: `Session moved from Table ${previousTable} to Table ${destination.tableCode}`, metadata: auditMetadata, tenantId: targetTenantId });
      platformEventBus.publish('session:table_transferred', { ...auditMetadata, sessionId, tenantId: targetTenantId, timestamp: now, serverPersisted: true });
      platformEventBus.publish('table:state:changed', { tableNumber: destination.tableNumber, tableCode: destination.tableCode, newState: 'OCCUPIED', sessionId, tenantId: targetTenantId });
      const projection = sessionProjectionService.getSessionProjection(sessionId, targetTenantId);
      if (projection) platformEventBus.publish('session:projection:updated', projection);
      return { success: true, transferId, session: savedSession, previousTable, destinationTable: destination };
    }
    const previousTable = sourceSession.tableCode || sourceSession.tableNumber;
    const updates = {
      tableId: destination.id,
      tableNumber: destination.tableNumber,
      tableCode: destination.tableCode,
      table_id: destination.id,
      table_number: destination.tableNumber,
      table_code: destination.tableCode,
      lastActivityAt: now,
      updatedAt: now,
      lastTableTransferId: transferId
    };
    const updatedSession = await sessionModel.updateSession(sessionId, updates, targetTenantId);
    if (!updatedSession) return { success: false, error: 'SESSION_UPDATE_FAILED' };

    const orders = orderModel.getOrdersForSession(sessionId, targetTenantId);
    const changedOrders = [];
    for (const order of orders) {
      Object.assign(order, {
        tableId: destination.id, table_id: destination.id,
        tableNumber: destination.tableNumber, table_number: destination.tableNumber,
        tableCode: destination.tableCode, table_code: destination.tableCode,
        updatedAt: now
      });
      if (order.data && typeof order.data === 'object') {
        order.data = { ...order.data, tableId: destination.id, table_id: destination.id,
          tableNumber: destination.tableNumber, table_number: destination.tableNumber,
          tableCode: destination.tableCode, table_code: destination.tableCode };
      }
      const embedded = Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []);
      embedded.forEach(ticket => Object.assign(ticket, {
        tableId: destination.id, table_id: destination.id,
        tableNumber: destination.tableNumber, table_number: destination.tableNumber,
        tableCode: destination.tableCode, table_code: destination.tableCode,
        sessionId, session_id: sessionId, updatedAt: now
      }));
      order.tickets = embedded;
      order.data = { ...(order.data || {}), tickets: embedded, items: order.items };
      const localOrders = offlineStore.getCollection('orders') || [];
      const idx = localOrders.findIndex(row => (row.id || row.orderId) === (order.id || order.orderId));
      if (idx >= 0) localOrders[idx] = order; else localOrders.push(order);
      offlineStore.setCollection('orders', localOrders);
      if (dg?.update) {
        try { await dg.update('orders', order.id || order.orderId, order); }
        catch (error) { console.warn('[itemTransferService] Order table transfer sync pending:', error.message); }
      }
      changedOrders.push(order);
    }

    // Update standalone KOT/BOT rows as well as embedded ticket snapshots.
    const standaloneTickets = offlineStore.getCollection('tickets') || [];
    const linkedTicketIds = new Set();
    changedOrders.forEach(order => {
      const embedded = Array.isArray(order.tickets) ? order.tickets : [];
      embedded.forEach(ticket => linkedTicketIds.add(ticket.ticketId || ticket.id));
    });
    const changedTickets = [];
    standaloneTickets.forEach(ticket => {
      if (!linkedTicketIds.has(ticket.ticketId || ticket.id)) return;
      Object.assign(ticket, {
        tableId: destination.id, table_id: destination.id,
        tableNumber: destination.tableNumber, table_number: destination.tableNumber,
        tableCode: destination.tableCode, table_code: destination.tableCode,
        sessionId, session_id: sessionId, updatedAt: now
      });
      changedTickets.push(ticket);
    });
    if (changedTickets.length) {
      offlineStore.setCollection('tickets', standaloneTickets);
      if (dg?.update) {
        for (const ticket of changedTickets) {
          try { await dg.update('tickets', ticket.id || ticket.ticketId, ticket); }
          catch (error) { console.warn('[itemTransferService] Ticket table transfer sync pending:', error.message); }
        }
      }
    }

    const auditMetadata = {
      transferId, sourceSessionId: sessionId, previousTable,
      destinationTable: destination.tableCode, destinationTableId: destination.id,
      affectedOrderIds: changedOrders.map(order => order.id || order.orderId),
      affectedTicketIds: Array.from(linkedTicketIds), reason: String(reason || '').trim()
    };
    sessionAuditModel.logEvent({
      sessionId, tableNumber: destination.tableNumber, eventType: 'SESSION_TABLE_TRANSFERRED',
      actorRole: 'WAITER',
      description: `Session moved from Table ${previousTable} to Table ${destination.tableCode}`,
      metadata: auditMetadata, tenantId: targetTenantId
    });
    platformEventBus.publish('session:table_transferred', { ...auditMetadata, sessionId, tenantId: targetTenantId, timestamp: now });
    platformEventBus.publish('table:state:changed', { tableNumber: destination.tableNumber, tableCode: destination.tableCode, newState: 'OCCUPIED', sessionId, tenantId: targetTenantId });
    const projection = sessionProjectionService.getSessionProjection(sessionId, targetTenantId);
    if (projection) platformEventBus.publish('session:projection:updated', projection);

    return { success: true, transferId, session: updatedSession, previousTable, destinationTable: destination };
  }

  async transferQueuedItem({ sourceSessionId, orderId, lineItemId, ticketId, destinationSessionId, reason = '', tenantId = null, operationId = null } = {}) {
    const targetTenantId = this._tenantId(tenantId);
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    if (!sourceSessionId || !orderId || !lineItemId || !destinationSessionId) {
      return { success: false, error: 'TRANSFER_DETAILS_REQUIRED' };
    }
    if (sourceSessionId === destinationSessionId) return { success: false, error: 'SAME_TABLE' };
    const operationKey = `ITEM-${orderId}-${lineItemId}-TO-${destinationSessionId}`;
    const transferId = operationId || this._operationId(operationKey);
    if (dg?.authoritativeMode) {
      await Promise.all(['table_sessions','orders','cancellation_requests','order_transfers'].map(collection => dg.getCollection(collection, targetTenantId)));
      const existingTransfer = (offlineStore.getCollection('order_transfers') || []).find(row => row.transferId === transferId || row.transfer_id === transferId);
      if (existingTransfer) {
        await dg.getCollection('orders', targetTenantId);
        const savedSource = await dg.getById('orders', orderId, targetTenantId);
        const savedDestination = await dg.getById('orders', existingTransfer.destinationOrderId || existingTransfer.destination_order_id, targetTenantId);
        if (!savedSource || !savedDestination) throw new Error('COMMITTED_TRANSFER_ORDERS_NOT_READABLE');
        await orderModel.syncConfirmedOrder(savedDestination);
        this._clearOperationId(operationKey);
        return { success: true, transferId, sourceOrder: savedSource, destinationOrder: savedDestination, idempotent: true };
      }
    }

    const sourceSession = sessionModel.getSession(sourceSessionId, targetTenantId);
    const destinationSession = sessionModel.getSession(destinationSessionId, targetTenantId);
    if (!sourceSession || ['CLOSED', 'BILL_GENERATED', 'PAYMENT_RECEIVED'].includes(String(sourceSession.status || '').toUpperCase())
      || ['GENERATED', 'PAID'].includes(String(sourceSession.billStatus || '').toUpperCase())) return { success: false, error: 'SOURCE_SESSION_NOT_TRANSFERABLE' };
    if (!destinationSession || destinationSession.status === 'CLOSED') return { success: false, error: 'DESTINATION_SESSION_NOT_ACTIVE' };
    if (['BILL_GENERATED', 'PAYMENT_RECEIVED'].includes(String(destinationSession.status).toUpperCase())
      || ['GENERATED', 'PAID'].includes(String(destinationSession.billStatus || '').toUpperCase())) {
      return { success: false, error: 'DESTINATION_BILL_LOCKED' };
    }

    const sourceOrderRecord = orderModel.getOrder(orderId, targetTenantId);
    const sourceOrder = sourceOrderRecord ? JSON.parse(JSON.stringify(sourceOrderRecord)) : null;
    if (!sourceOrder || (sourceOrder.sessionId || sourceOrder.session_id) !== sourceSessionId) {
      return { success: false, error: 'SOURCE_ORDER_NOT_FOUND' };
    }
    const sourceLine = (sourceOrder.items || []).find(item => item.lineItemId === lineItemId);
    if (!sourceLine) return { success: false, error: 'SOURCE_LINE_NOT_FOUND' };
    if (['CANCELLED', 'VOIDED'].includes(String(sourceLine.itemStatus || sourceLine.status || '').toUpperCase())
      || sourceLine.transferStatus === 'TRANSFERRED_OUT') {
      return { success: false, error: 'LINE_ALREADY_REMOVED' };
    }

    const allTickets = Array.isArray(sourceOrder.tickets) ? sourceOrder.tickets : (sourceOrder.data?.tickets || []);
    sourceOrder.tickets = allTickets;
    const sourceTicket = allTickets.find(ticket =>
      (ticket.ticketId || ticket.id) === ticketId
      && (ticket.sessionId || ticket.session_id) === sourceSessionId
      && (ticket.orderId || ticket.order_id) === orderId
    );
    if (!sourceTicket) return { success: false, error: 'SOURCE_TICKET_NOT_FOUND' };
    const ticketLine = (sourceTicket.items || []).find(item => item.lineItemId === lineItemId);
    if (!ticketLine) return { success: false, error: 'TICKET_LINE_NOT_FOUND' };
    const status = String(ticketLine.itemStatus || ticketLine.status || sourceLine.itemStatus || 'QUEUED').toUpperCase();
    if (status !== 'QUEUED') return { success: false, error: 'ONLY_QUEUED_ITEMS_CAN_BE_MOVED' };
    if (sourceLine.pendingCancellationRequestId) return { success: false, error: 'CANCELLATION_ALREADY_PENDING' };

    const now = new Date().toISOString();
    const quantity = Number(sourceLine.quantity || 1);
    const price = Number(sourceLine.price || sourceLine.unitPrice || sourceLine.sellingPrice || 0);

    // Create the destination order through the canonical order pipeline so it
    // receives its own stable line ID and a normal KOT/BOT dispatch.
    const destinationOrder = await orderModel.createOrder({
      sessionId: destinationSessionId,
      tableNumber: destinationSession.tableNumber || destinationSession.table_number,
      tableCode: destinationSession.tableCode || destinationSession.table_code,
      waiterId: destinationSession.assignedWaiterId || destinationSession.assigned_waiter_id,
      tenantId: targetTenantId,
      items: [{
        itemId: sourceLine.itemId || sourceLine.itemCode,
        itemCode: sourceLine.itemCode || sourceLine.itemId,
        name: sourceLine.name || sourceLine.itemName,
        price,
        quantity,
        recipeId: sourceLine.recipeId || null,
        routing: sourceLine.routing || (sourceTicket.ticketType === 'BOT' ? 'BAR_LINE' : 'KITCHEN_LINE'),
        category: sourceLine.category || (sourceTicket.ticketType === 'BOT' ? 'BEVERAGES' : 'FOOD'),
        selectedModifiers: sourceLine.selectedModifiers || [],
        notes: sourceLine.notes || ''
      }],
      subtotal: price * quantity,
      notes: 'Transferred from ' + (sourceSession.tableCode || sourceSession.tableNumber),
      operationId: transferId,
      deferPersistence: !!dg?.authoritativeMode
    });
    const destinationLine = (destinationOrder.items || [])[0];
    if (!destinationLine) return { success: false, error: 'DESTINATION_ORDER_LINE_CREATE_FAILED' };
    destinationLine.transferId = transferId;
    destinationLine.transferredFrom = { sessionId: sourceSessionId, orderId, lineItemId, ticketId };
    destinationLine.transferReason = String(reason || '').trim();
    destinationOrder.data = { ...(destinationOrder.data || {}), items: destinationOrder.items };

    const destinationTickets = Array.isArray(destinationOrder.tickets) ? destinationOrder.tickets : (destinationOrder.data?.tickets || []);
    destinationTickets.forEach(ticket => (ticket.items || []).forEach(item => {
      if (item.lineItemId === destinationLine.lineItemId) {
        item.transferId = transferId;
        item.transferredFrom = destinationLine.transferredFrom;
      }
    }));
    destinationOrder.tickets = destinationTickets;
    destinationOrder.data.tickets = destinationTickets;
    // Remove the source line from the bill and production queue, retaining its
    // original line/ticket as auditable transfer history.
    sourceLine.itemStatus = 'CANCELLED';
    sourceLine.status = 'CANCELLED';
    sourceLine.transferStatus = 'TRANSFERRED_OUT';
    sourceLine.transferId = transferId;
    sourceLine.transferredAt = now;
    sourceLine.transferredToSessionId = destinationSessionId;
    sourceLine.transferReason = String(reason || '').trim();
    sourceOrder.updatedAt = now;
    const sourceTickets = Array.isArray(sourceOrder.tickets) ? sourceOrder.tickets : (sourceOrder.data?.tickets || []);
    sourceTickets.forEach(candidate => {
      if ((candidate.ticketId || candidate.id) === (sourceTicket.ticketId || sourceTicket.id)) {
        const item = (candidate.items || []).find(i => i.lineItemId === lineItemId);
        if (item) {
          item.itemStatus = 'CANCELLED';
          item.status = 'CANCELLED';
          item.transferStatus = 'TRANSFERRED_OUT';
          item.transferId = transferId;
          item.transferredAt = now;
          item.transferredToSessionId = destinationSessionId;
          item.transferReason = String(reason || '').trim();
        }
        const active = (candidate.items || []).filter(i => !['CANCELLED', 'VOIDED'].includes(String(i.itemStatus || i.status).toUpperCase()));
        if (!active.length) candidate.status = 'CANCELLED';
        candidate.updatedAt = now;
      }
    });
    sourceOrder.tickets = sourceTickets;
    sourceOrder.data = { ...(sourceOrder.data || {}), tickets: sourceTickets, items: sourceOrder.items };
    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_anchor_transfer_order_line', {
        p_tenant_id: targetTenantId,
        p_transfer_id: transferId,
        p_source_order_id: orderId,
        p_source_expected_version: Number(sourceOrder.version || sourceOrder.data?.version || 1),
        p_source_order: sourceOrder,
        p_destination_order: destinationOrder
      });
      const payload = response.data || {};
      if (payload.success !== true || !payload.sourceOrder || !payload.destinationOrder) throw new Error(payload.error || 'ORDER_ITEM_TRANSFER_NOT_CONFIRMED');
      await dg.getCollection('orders', targetTenantId);
      const savedSource = await dg.getById('orders', orderId, targetTenantId);
      const savedDestination = await dg.getById('orders', payload.destinationOrder.id, targetTenantId);
      if (!savedSource || !savedDestination) throw new Error('ORDER_ITEM_TRANSFER_COMMITTED_BUT_NOT_READABLE');
      await orderModel.syncConfirmedOrder(savedDestination);
      this._clearOperationId(operationKey);
      const auditPayload = { transferId, sourceSessionId, destinationSessionId, sourceOrderId: orderId, destinationOrderId: savedDestination.id, sourceLineItemId: lineItemId, destinationLineItemId: destinationLine.lineItemId, sourceTicketId: ticketId, destinationTable: destinationSession.tableCode || destinationSession.tableNumber, itemName: sourceLine.name || sourceLine.itemName, quantity, reason: String(reason || '').trim() };
      sessionAuditModel.logEvent({ sessionId: sourceSessionId, tableNumber: sourceSession.tableNumber, eventType: 'ORDER_ITEM_TRANSFERRED_OUT', actorRole: 'WAITER', description: `${quantity}x ${sourceLine.name || sourceLine.itemName} transferred to Table ${auditPayload.destinationTable}`, metadata: auditPayload, tenantId: targetTenantId });
      sessionAuditModel.logEvent({ sessionId: destinationSessionId, tableNumber: destinationSession.tableNumber, eventType: 'ORDER_ITEM_TRANSFERRED_IN', actorRole: 'WAITER', description: `${quantity}x ${sourceLine.name || sourceLine.itemName} received from Table ${sourceSession.tableCode || sourceSession.tableNumber}`, metadata: auditPayload, tenantId: targetTenantId });
      platformEventBus.publish('item:transferred', { ...auditPayload, tenantId: targetTenantId, serverPersisted: true });
      return { success: true, transferId, sourceOrder: savedSource, destinationOrder: savedDestination, destinationLine };
    }
    await this._persistOrder(destinationOrder, targetTenantId);
    await this._persistOrder(sourceOrder, targetTenantId);

    // Keep the standalone ticket mirror in sync with the embedded ticket.
    const standaloneTickets = offlineStore.getCollection('tickets', targetTenantId) || [];
    const standalone = standaloneTickets.find(t => (t.ticketId || t.id) === (sourceTicket.ticketId || sourceTicket.id));
    if (standalone) {
      const item = (standalone.items || []).find(i => i.lineItemId === lineItemId);
      if (item) Object.assign(item, {
        itemStatus: 'CANCELLED', status: 'CANCELLED', transferStatus: 'TRANSFERRED_OUT',
        transferId, transferredAt: now, transferredToSessionId: destinationSessionId, transferReason: String(reason || '').trim()
      });
      const active = (standalone.items || []).filter(i => !['CANCELLED', 'VOIDED'].includes(String(i.itemStatus || i.status).toUpperCase()));
      if (!active.length) standalone.status = 'CANCELLED';
      standalone.updatedAt = now;
      offlineStore.setCollection('tickets', standaloneTickets);
    }

    if (dg?.update && standalone) dg.update('tickets', standalone.id || standalone.ticketId, standalone)
      .catch(error => console.warn('[itemTransferService] Ticket sync pending:', error.message));

    const auditPayload = {
      transferId, sourceSessionId, destinationSessionId, sourceOrderId: orderId,
      destinationOrderId: destinationOrder.id, sourceLineItemId: lineItemId,
      destinationLineItemId: destinationLine.lineItemId, sourceTicketId: ticketId,
      destinationTable: destinationSession.tableCode || destinationSession.tableNumber,
      itemName: sourceLine.name || sourceLine.itemName, quantity, reason: String(reason || '').trim()
    };
    sessionAuditModel.logEvent({
      sessionId: sourceSessionId, tableNumber: sourceSession.tableNumber,
      eventType: 'ORDER_ITEM_TRANSFERRED_OUT', actorRole: 'WAITER',
      description: `${quantity}x ${sourceLine.name || sourceLine.itemName} transferred to Table ${auditPayload.destinationTable}`,
      metadata: auditPayload, tenantId: targetTenantId
    });
    sessionAuditModel.logEvent({
      sessionId: destinationSessionId, tableNumber: destinationSession.tableNumber,
      eventType: 'ORDER_ITEM_TRANSFERRED_IN', actorRole: 'WAITER',
      description: `${quantity}x ${sourceLine.name || sourceLine.itemName} received from Table ${sourceSession.tableCode || sourceSession.tableNumber}`,
      metadata: auditPayload, tenantId: targetTenantId
    });

    platformEventBus.publish('item:transferred', { ...auditPayload, tenantId: targetTenantId });
    const sourceProjection = sessionProjectionService.getSessionProjection(sourceSessionId, targetTenantId);
    const destinationProjection = sessionProjectionService.getSessionProjection(destinationSessionId, targetTenantId);
    if (sourceProjection) platformEventBus.publish('session:projection:updated', sourceProjection);
    if (destinationProjection) platformEventBus.publish('session:projection:updated', destinationProjection);

    await orderModel.syncConfirmedOrder(destinationOrder);
    return { success: true, transferId, sourceOrder: sourceOrder, destinationOrder, destinationLine };
  }
}

export const itemTransferService = new ItemTransferService();
