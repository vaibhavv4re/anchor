/**
 * BusinessOS Platform - Session Projection Service (Recommendation 3.5 & PD-006)
 * Generates frozen SessionProjection objects for Waiter, Manager, Kitchen, and Cashier screens.
 * Emits session:projection:updated for CQRS real-time UI broadcast.
 */

import { sessionModel } from './sessionModel.js';
import { orderModel } from '../ordering/orderModel.js';
import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { tableMasterModel, getTableDisplayLabel } from '../layout/tableMasterModel.js';
import { tenantModel } from '../tenant/tenantModel.js';
import { taxConfigurationModel } from '../accounting/taxConfigurationModel.js';
import { menuMasterModel } from '../ordering/menuMasterModel.js';
import { cancellationModel } from '../ordering/cancellationModel.js';
import { preparedHoldModel } from '../ordering/preparedHoldModel.js';
import { resolveBillDiscountRecords } from '../offers/offerEngine.js';

/**
 * Resolve an order line's menu category for tax classification, falling back to
 * the menu master by item code when the line carries no category. Mirrors
 * billRevisionModel._enrichItemsForTax so the waiter running-bill preview splits
 * Food vs Bar identically to the final cashier invoice.
 */
function resolveMenuCategory(itemCode, category) {
  if (category) return category;
  if (itemCode && menuMasterModel && typeof menuMasterModel.getItem === 'function') {
    const mi = menuMasterModel.getItem(itemCode);
    if (mi && mi.category) return mi.category;
  }
  return null;
}

/**
 * Order-time offer pins travel with the billable line so the running bill can
 * derive line-scoped discount records without re-evaluating live offers.
 */
function offerFieldsOf(item = {}) {
  const rawSnaps = item.offerSnapshots || item.offer_snapshots
    || (item.offerSnapshot ? [item.offerSnapshot] : null)
    || (item.offer_snapshot ? [item.offer_snapshot] : null)
    || [];
  const offerSnapshots = (Array.isArray(rawSnaps) ? rawSnaps : [rawSnaps])
    .filter((s) => s && typeof s === 'object');
  if (offerSnapshots.length === 0) return {};
  const label = item.offerLabel || item.offer_label
    || offerSnapshots.map((s) => s.label || s.offerName).filter(Boolean).join(' + ')
    || null;
  return {
    offerSnapshots,
    offerSnapshot: offerSnapshots[0],
    ...(label ? { offerLabel: label } : {})
  };
}

class SessionProjectionService {
  constructor() {
    this._initSubscribers();
  }

  _initSubscribers() {
    platformEventBus.subscribe('session:created', (envelope) => {
      const payload = envelope.payload || envelope;
      const projection = this.getSessionProjection(payload.sessionId);
      if (projection) platformEventBus.publish('session:projection:updated', projection);
    });

    platformEventBus.subscribe('session:milestone:changed', (envelope) => {
      const payload = envelope.payload || envelope;
      const projection = this.getSessionProjection(payload.sessionId);
      if (projection) platformEventBus.publish('session:projection:updated', projection);
    });

    platformEventBus.subscribe('order:confirmed', (envelope) => {
      const payload = envelope.payload || envelope;
      if (payload.sessionId) {
        const projection = this.getSessionProjection(payload.sessionId);
        if (projection) platformEventBus.publish('session:projection:updated', projection);
      }
    });

    platformEventBus.subscribe('ticket:status_changed', (envelope) => {
      const payload = envelope.payload || envelope;
      const ticket = payload.ticket;
      if (ticket && ticket.sessionId) {
        const projection = this.getSessionProjection(ticket.sessionId);
        if (projection) platformEventBus.publish('session:projection:updated', projection);
      }
    });

    platformEventBus.subscribe('ticket:item_status_changed', (envelope) => {
      const payload = envelope.payload || envelope;
      const ticket = payload.ticket;
      if (ticket && ticket.sessionId) {
        const projection = this.getSessionProjection(ticket.sessionId);
        if (projection) platformEventBus.publish('session:projection:updated', projection);
      }
    });

    // Cancellation workflow: refresh the waiter projection whenever a request or
    // disposition moves (REQUESTED chip, cancelled line removal, hold buckets).
    ['cancellation:requested', 'cancellation:decided', 'cancellation:reversed', 'cancellation:projection_refresh'].forEach(eventName => {
      platformEventBus.subscribe(eventName, (envelope) => {
        const payload = envelope.payload || envelope;
        const sessionId = payload.sessionId || payload.request?.sessionId || payload.originalRequestId || null;
        if (sessionId) {
          const projection = this.getSessionProjection(sessionId);
          if (projection) platformEventBus.publish('session:projection:updated', projection);
        }
      });
    });
  }

  /**
   * Generates a frozen schema SessionProjection object with real order and ticket data.
   * @param {string} sessionId 
   * @param {string|null} tenantId 
   * @returns {Object|null} SessionProjection
   */
  getSessionProjection(sessionId, tenantId = null) {
    const session = sessionModel.getSession(sessionId, tenantId);
    if (!session) return null;

    const targetTenantId = session.tenantId || tenantId;
    const employees = offlineStore.getCollection('employees', targetTenantId) || offlineStore.getCollection('employees') || [];
    const resolvedWaiterId = session.assignedWaiterId || session.waiterId || session.waiter_id || null;
    const waiter = resolvedWaiterId
      ? employees.find(e => e.id === resolvedWaiterId || e.employeeId === resolvedWaiterId || e.name === resolvedWaiterId || e.employee_code === resolvedWaiterId)
      : null;

    const orders = orderModel.getOrdersForSession(session.id || session.sessionId, targetTenantId);
    const tickets = orderModel.getTicketsForSession(session.id || session.sessionId, targetTenantId);
    // Cashier emergency bills intentionally create no order/KOT/BOT records.
    // Their immutable bill revision is therefore the authoritative source for
    // the waiter running-bill projection when operational orders are absent.
    const revisionRows = offlineStore.getCollection('bill_revisions') || [];
    const latestBillRevision = revisionRows
      .filter(r => (r.sessionId === (session.id || session.sessionId) || r.session_id === (session.id || session.sessionId))
        && (!targetTenantId || r.tenantId === targetTenantId || r.tenant_id === targetTenantId))
      .sort((a, b) => Number(a.revisionNumber || 0) - Number(b.revisionNumber || 0))
      .slice(-1)[0] || null;
    const cashierRevisionOnly = Boolean(latestBillRevision
      && String(latestBillRevision.billingSource || '').startsWith('CASHIER_')
      && orders.length === 0 && tickets.length === 0);

    const foodItems = [];
    const drinkItems = [];
    const readyItems = [];
    const preparingItems = [];
    const queuedItems = [];
    const servedItems = [];
    const cancelledItems = [];

    const isRemovedStatus = (s) => ['CANCELLED', 'VOIDED'].includes(String(s || '').toUpperCase());

    // Extract items from dispatched tickets
    tickets.forEach(t => {
      (t.items || []).forEach(item => {
        const itemStatus = item.itemStatus || item.status || t.status || 'QUEUED';
        const createdAt = t.createdAt || session.createdAt || new Date().toISOString();
        const elapsedMins = Math.max(0, Math.floor((new Date() - new Date(createdAt)) / 60000));

        const entry = {
          lineItemId: item.lineItemId || item.itemId || `${t.id}_${item.name}`,
          itemId: item.itemId,
          name: item.name || item.itemName || 'Dish',
          quantity: item.quantity || item.qty || 1,
          status: itemStatus,
          itemStatus: itemStatus,
          ticketId: t.ticketId || t.id,
          ticketType: t.ticketType,
          orderId: t.orderId || t.id,
          stationName: item.stationName || t.destination || 'KITCHEN',
          createdAt,
          elapsedMinutes: elapsedMins,
          notes: item.notes || '',
          isReady: itemStatus === 'READY',
          isPreparing: itemStatus === 'PREPARING',
          isQueued: itemStatus === 'QUEUED',
          isServed: itemStatus === 'SERVED',
          ...offerFieldsOf(item)
        };

        // Cancelled lines drop out of live buckets and the bill; they surface
        // through the cancelledItems bucket only (strike-through in the UI).
        if (isRemovedStatus(itemStatus)) {
          cancelledItems.push(entry);
          return;
        }

        if (t.ticketType === 'BOT' || t.destination === 'BAR' || item.routing === 'BAR_LINE') {
          drinkItems.push(entry);
        } else {
          foodItems.push(entry);
        }

        if (itemStatus === 'READY') {
          readyItems.push(entry);
        } else if (itemStatus === 'PREPARING') {
          preparingItems.push(entry);
        } else if (itemStatus === 'QUEUED') {
          queuedItems.push(entry);
        } else if (itemStatus === 'SERVED') {
          servedItems.push(entry);
        }
      });
    });

    // Fallback: extract from raw orders if tickets have not been split
    if (!foodItems.length && !drinkItems.length) {
      orders.forEach(o => {
        (o.items || []).forEach(item => {
          const itemStatus = item.itemStatus || o.orderStatus || 'CONFIRMED';
          if (isRemovedStatus(itemStatus)) {
            cancelledItems.push({
              lineItemId: item.lineItemId || item.itemId,
              itemId: item.itemId,
              name: item.name || item.itemName || 'Dish',
              quantity: item.quantity || 1,
              status: itemStatus,
              itemStatus: itemStatus,
              orderId: o.orderId || o.id,
              stationName: item.routing === 'BAR_LINE' ? 'BAR' : 'KITCHEN'
            });
            return;
          }
          const entry = {
            lineItemId: item.lineItemId || item.itemId,
            itemId: item.itemId,
            name: item.name || item.itemName || 'Dish',
            quantity: item.quantity || 1,
            status: itemStatus,
            itemStatus: itemStatus,
            ticketId: null,
            orderId: o.orderId || o.id,
            stationName: item.routing === 'BAR_LINE' ? 'BAR' : 'KITCHEN',
            notes: item.notes || '',
            isReady: itemStatus === 'READY',
            isPreparing: itemStatus === 'PREPARING',
            isQueued: itemStatus === 'QUEUED' || itemStatus === 'CONFIRMED',
            isServed: itemStatus === 'SERVED',
            ...offerFieldsOf(item)
          };
          if (item.routing === 'BAR_LINE' || item.category === 'BEVERAGES & BAR') {
            drinkItems.push(entry);
          } else {
            foodItems.push(entry);
          }
          if (itemStatus === 'READY') {
            readyItems.push(entry);
          } else if (itemStatus === 'SERVED') {
            servedItems.push(entry);
          }
        });
      });
    }

    // Build consolidated itemized list from all orders in session
    // (cancelled/voided lines are excluded so the running bill drops them automatically)
    const itemizedList = [];
    orders.forEach(o => {
      (o.items || []).forEach(item => {
        const itemStatus = item.itemStatus || o.orderStatus || 'CONFIRMED';
        if (isRemovedStatus(itemStatus)) return;
        const itemPrice = parseFloat(item.price || item.unitPrice || item.sellingPrice || 0);
        const itemQty = parseInt(item.quantity || item.qty || 1, 10);
        const lineTotal = parseFloat(item.lineTotal || item.total || (itemPrice * itemQty));
        itemizedList.push({
          lineItemId: item.lineItemId || item.lineId || item.id || item.itemId || `${o.id}_${item.name}`,
          itemId: item.itemId,
          itemCode: item.itemCode || item.itemId,
          category: resolveMenuCategory(item.itemCode || item.itemId, item.category),
          name: item.name || item.itemName || 'Dish',
          price: itemPrice,
          quantity: itemQty,
          lineTotal,
          orderId: o.orderId || o.id,
          status: itemStatus,
          ...offerFieldsOf(item)
        });
      });
    });

    // Fallback: if orders list is empty but tickets exist for session, recover itemized list from tickets
    if (itemizedList.length === 0 && tickets.length > 0) {
      tickets.forEach(t => {
        (t.items || []).forEach(item => {
          const itemStatus = item.itemStatus || t.status || 'CONFIRMED';
          if (isRemovedStatus(itemStatus)) return;
          const itemPrice = parseFloat(item.price || item.unitPrice || item.sellingPrice || 0);
          const itemQty = parseInt(item.quantity || item.qty || 1, 10);
          const lineTotal = parseFloat(item.lineTotal || item.total || (itemPrice * itemQty));
          itemizedList.push({
            lineItemId: item.lineItemId || item.lineId || item.id || item.itemId || `${t.id}_${item.name}`,
            itemId: item.itemId,
            itemCode: item.itemCode || item.itemId,
            category: resolveMenuCategory(item.itemCode || item.itemId, item.category),
            name: item.name || item.itemName || 'Dish',
            price: itemPrice,
            quantity: itemQty,
            lineTotal,
            orderId: t.orderId || t.id,
            status: itemStatus,
            ...offerFieldsOf(item)
          });
        });
      });
    }

    // Cashier emergency bills have no order rows by design. Project their
    // immutable revision items so the waiter sees the actual bill, not ₹0.
    if (itemizedList.length === 0 && cashierRevisionOnly) {
      (latestBillRevision.items || []).forEach((item, index) => {
        const quantity = Number(item.quantity || 1);
        const price = Number(item.price || item.unitPrice || 0);
        itemizedList.push({
          ...item,
          lineItemId: item.lineItemId || item.lineId || item.id || item.itemId || `cashier_${session.id}_${index}`,
          itemId: item.itemId || item.id,
          itemCode: item.itemCode || item.itemId || item.id,
          name: item.name || item.itemName || 'Bill Item',
          price,
          quantity,
          lineTotal: Number(item.lineTotal ?? (price * quantity)),
          status: 'CONFIRMED'
        });
      });
    }

    // Per-line tax via the Centralized Tax engine so the running-bill preview
    // matches the final invoice exactly (food GST vs explicitly-marked liquor VAT).
    // Offer discounts come from order-time snapshots pinned on each line; bills
    // never re-evaluate live offers.
    const discountRecords = resolveBillDiscountRecords(
      itemizedList,
      cashierRevisionOnly ? (latestBillRevision.discountRecords || []) : []
    );
    const computedBillTax = taxConfigurationModel.computeBillTax({
      items: itemizedList,
      discountRecords,
      isIntraState: true,
      tenantId: targetTenantId,
      includeServiceCharge: false
    });
    // Preserve the exact cashier revision totals/fiscal split for emergency
    // and cashier-edited bills; recomputation is only a fallback for older snapshots.
    const billTax = cashierRevisionOnly ? {
      ...computedBillTax,
      grossSales: Number(latestBillRevision.grossSales ?? computedBillTax.grossSales),
      discountsTotal: Number(latestBillRevision.discountsTotal ?? computedBillTax.discountsTotal),
      taxableAmount: Number(latestBillRevision.taxableAmount ?? computedBillTax.taxableAmount),
      cgstAmount: Number(latestBillRevision.cgstAmount ?? computedBillTax.cgstAmount),
      sgstAmount: Number(latestBillRevision.sgstAmount ?? computedBillTax.sgstAmount),
      serviceChargeAmount: Number(latestBillRevision.serviceChargeAmount ?? computedBillTax.serviceChargeAmount),
      totalTax: Number(latestBillRevision.totalTax ?? computedBillTax.totalTax),
      grandTotal: Number(latestBillRevision.grandTotal ?? computedBillTax.grandTotal),
      taxLines: latestBillRevision.taxLines || computedBillTax.taxLines,
      charges: latestBillRevision.charges || computedBillTax.charges,
      fiscalSections: latestBillRevision.fiscalSections || computedBillTax.fiscalSections
    } : computedBillTax;

    const calculatedSubtotal = itemizedList.reduce((sum, it) => sum + (parseFloat(it.lineTotal) || 0), 0);
    const ordersSubtotal = orders.reduce((sum, o) => sum + (parseFloat(o.subtotal || o.totalAmount || o.total_amount) || 0), 0);
    const subtotal = itemizedList.length > 0
      ? (billTax.taxableAmount > 0 ? billTax.taxableAmount : (calculatedSubtotal > 0 ? calculatedSubtotal : ordersSubtotal))
      : 0;

    const cgstPercent = billTax.cgstPercent;
    const sgstPercent = billTax.sgstPercent;
    const serviceChargePercent = billTax.serviceChargePercent;
    const cgstAmount = billTax.cgstAmount;
    const sgstAmount = billTax.sgstAmount;
    const serviceChargeAmount = billTax.serviceChargeAmount;
    const taxAmount = billTax.totalTax;
    const grandTotal = billTax.grandTotal;

    const guestNotes = session.guestNotes || session.notes || '';
    const dietaryTags = session.dietaryTags || [];
    const celebrationFlag = session.celebrationFlag || null;

    const createdAt = session.createdAt ? new Date(session.createdAt) : new Date();
    const elapsedMinutes = Math.max(0, Math.floor((new Date() - createdAt) / 60000));
    const elapsedTime = `${elapsedMinutes} min`;

    const isPartiallyReady = readyItems.length > 0 && (preparingItems.length > 0 || queuedItems.length > 0);
    const isFullyReady = readyItems.length > 0 && preparingItems.length === 0 && queuedItems.length === 0;

    let guestScript = 'Order is in queue.';
    if (isFullyReady) {
      guestScript = 'All ordered dishes are ready for table service!';
    } else if (isPartiallyReady) {
      guestScript = `${readyItems.length} dish${readyItems.length !== 1 ? 'es are' : ' is'} ready for pickup, and remaining dishes are being prepared.`;
    } else if (preparingItems.length > 0) {
      guestScript = `${preparingItems.length} dish${preparingItems.length !== 1 ? 'es are' : ' is'} currently being prepared in the kitchen.`;
    } else if (queuedItems.length > 0) {
      guestScript = `Order confirmed and queued in kitchen.`;
    }

    // Resolve through the stable master ID before falling back to the numeric snapshot.
    const master = tableMasterModel.getTableMaster(session.tableId || session.table_id)
      || tableMasterModel.getTableMaster(session.tableCode || session.table_code)
      || tableMasterModel.getTableMaster(session.tableNumber || session.table_number);
    const canonicalTableCode = (master ? getTableDisplayLabel(master) : null)
      || session.tableCode || session.table_code
      || `T-${String(session.tableNumber || session.table_number || 1).padStart(2, '0')}`;
    const canonicalTableNum = master ? master.tableNumber : (session.tableNumber || session.table_number || null);

    // Cancellation workflow buckets for the waiter tablet (amber REQUESTED chips,
    // struck CANCELLED rows, hold awareness).
    const sessionRequests = cancellationModel.getRequestsForSession(session.id || session.sessionId, targetTenantId);
    const pendingCancellationRequests = sessionRequests.filter(r =>
      ['REQUESTED', 'PENDING_MANAGER_DISPOSITION'].includes(r.status));
    const holds = preparedHoldModel.getHolds(targetTenantId)
      .filter(h => h.sourceSessionId === (session.id || session.sessionId));

    return {
      sessionId: session.id || session.sessionId,
      tableId: session.tableId || (master ? master.id : `tbl_${canonicalTableNum || 1}`),
      tableNumber: canonicalTableNum,
      tableCode: canonicalTableCode,
      table_code: canonicalTableCode,
      guestCount: session.guestCount || 2,
      waiter: {
        id: resolvedWaiterId,
        name: waiter ? waiter.name : (session.waiterName || session.waiter_name || resolvedWaiterId || 'Staff')
      },
      status: session.status || 'GUESTS_SEATED',
      orderCount: orders.length,
      orders,
      tickets,
      foodItems,
      drinkItems,
      readyItems,
      preparingItems,
      queuedItems,
      servedItems,
      cancelledItems,
      pendingCancellationRequests,
      holds,
      isPartiallyReady,
      isFullyReady,
      guestScript,
      itemizedList,
      subtotal,
      grossSales: Number(billTax.grossSales || calculatedSubtotal || 0),
      discountsTotal: Number(billTax.discountsTotal || 0),
      discountRecords,
      pricingMode: session.pricingMode || session.pricing_mode || null,
      cgstAmount,
      sgstAmount,
      serviceChargeAmount,
      taxAmount,
      grandTotal,
      taxLines: billTax.taxLines || [],
      charges: billTax.charges || [],
      fiscalSections: billTax.fiscalSections || [],
      billStatus: session.status === 'BILL_GENERATED' ? 'GENERATED' : (session.status === 'PAYMENT_RECEIVED' || session.status === 'CLOSED' ? 'PAID' : 'NONE'),
      paymentStatus: session.status === 'PAYMENT_RECEIVED' || session.status === 'CLOSED' ? 'COMPLETED' : 'PENDING',
      elapsedTime,
      lastActivity: session.lastActivityAt || session.createdAt,
      guestNotes: session.guestNotes || '',
      dietaryTags: session.dietaryTags || [],
      celebrationFlag: session.celebrationFlag || null,
      tenantId: targetTenantId,
      correlationId: session.correlationId
    };
  }

  getActiveProjectionForTable(tableNumber, tenantId = null) {
    const activeSession = sessionModel.getActiveSessionForTable(tableNumber, tenantId);
    if (!activeSession) return null;
    return this.getSessionProjection(activeSession.id, tenantId);
  }
}

export const sessionProjectionService = new SessionProjectionService();
