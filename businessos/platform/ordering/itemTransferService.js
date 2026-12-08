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

class ItemTransferService {
  _tenantId(value = null) {
    if (value) return value;
    try { return JSON.parse(sessionStorage.getItem('ros_session') || '{}').tenantId || 'tenant_h0qc7wf'; }
    catch (_) { return 'tenant_h0qc7wf'; }
  }

  _persistOrder(order, tenantId) {
    const orders = offlineStore.getCollection('orders', tenantId) || [];
    const index = orders.findIndex(o => (o.id || o.orderId) === (order.id || order.orderId));
    if (index >= 0) orders[index] = order;
    else orders.push(order);
    offlineStore.setCollection('orders', orders);
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    if (dg?.update) dg.update('orders', order.id || order.orderId, order)
      .catch(error => console.warn('[itemTransferService] Order sync pending:', error.message));
  }

  _syncSourceTicket(order, ticket, lineId, now) {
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

  async transferQueuedItem({ sourceSessionId, orderId, lineItemId, ticketId, destinationSessionId, reason = '', tenantId = null } = {}) {
    const targetTenantId = this._tenantId(tenantId);
    if (!sourceSessionId || !orderId || !lineItemId || !destinationSessionId) {
      return { success: false, error: 'TRANSFER_DETAILS_REQUIRED' };
    }
    if (sourceSessionId === destinationSessionId) return { success: false, error: 'SAME_TABLE' };

    const sourceSession = sessionModel.getSession(sourceSessionId, targetTenantId);
    const destinationSession = sessionModel.getSession(destinationSessionId, targetTenantId);
    if (!sourceSession || ['CLOSED', 'BILL_GENERATED', 'PAYMENT_RECEIVED'].includes(String(sourceSession.status || '').toUpperCase())
      || ['GENERATED', 'PAID'].includes(String(sourceSession.billStatus || '').toUpperCase())) return { success: false, error: 'SOURCE_SESSION_NOT_TRANSFERABLE' };
    if (!destinationSession || destinationSession.status === 'CLOSED') return { success: false, error: 'DESTINATION_SESSION_NOT_ACTIVE' };
    if (['BILL_GENERATED', 'PAYMENT_RECEIVED'].includes(String(destinationSession.status).toUpperCase())
      || ['GENERATED', 'PAID'].includes(String(destinationSession.billStatus || '').toUpperCase())) {
      return { success: false, error: 'DESTINATION_BILL_LOCKED' };
    }

    const sourceOrder = orderModel.getOrder(orderId, targetTenantId);
    if (!sourceOrder || (sourceOrder.sessionId || sourceOrder.session_id) !== sourceSessionId) {
      return { success: false, error: 'SOURCE_ORDER_NOT_FOUND' };
    }
    const sourceLine = (sourceOrder.items || []).find(item => item.lineItemId === lineItemId);
    if (!sourceLine) return { success: false, error: 'SOURCE_LINE_NOT_FOUND' };
    if (['CANCELLED', 'VOIDED'].includes(String(sourceLine.itemStatus || sourceLine.status || '').toUpperCase())
      || sourceLine.transferStatus === 'TRANSFERRED_OUT') {
      return { success: false, error: 'LINE_ALREADY_REMOVED' };
    }

    const allTickets = orderModel.getAllTickets(targetTenantId);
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
    const transferId = 'xfer_' + Math.random().toString(36).slice(2, 11);
    const quantity = Number(sourceLine.quantity || 1);
    const price = Number(sourceLine.price || sourceLine.unitPrice || sourceLine.sellingPrice || 0);

    // Create the destination order through the canonical order pipeline so it
    // receives its own stable line ID and a normal KOT/BOT dispatch.
    const destinationOrder = orderModel.createOrder({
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
      notes: 'Transferred from ' + (sourceSession.tableCode || sourceSession.tableNumber)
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
    this._persistOrder(destinationOrder, targetTenantId);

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
    this._persistOrder(sourceOrder, targetTenantId);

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

    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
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

    try { await orderModel.syncConfirmedOrder(destinationOrder); }
    catch (error) {
      console.warn('[itemTransferService] Destination order remains locally recorded; sync will retry:', error.message);
    }
    return { success: true, transferId, sourceOrder: sourceOrder, destinationOrder, destinationLine };
  }
}

export const itemTransferService = new ItemTransferService();
