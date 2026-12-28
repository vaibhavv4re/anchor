/**
 * BusinessOS Platform - Session Milestone Lifecycle State Machine (PD-008)
 * Manages guest service lifecycle milestones cleanly separated from physical table asset states.
 */

import { sessionModel } from './sessionModel.js';
import { platformEventBus } from '../events/platformEvents.js';
import { tableStateMachine, PhysicalTableStates } from '../table_state/tableStateMachine.js';
import { billRevisionModel } from '../billing/billRevisionModel.js';
import { offlineStore } from '../offline_store/offlineStore.js';

export const SessionMilestones = Object.freeze({
  GUESTS_SEATED: 'GUESTS_SEATED',
  ORDERS_STARTED: 'ORDERS_STARTED',
  ORDERS_CONFIRMED: 'ORDERS_CONFIRMED',
  KITCHEN_UPDATES: 'KITCHEN_UPDATES',
  BILL_GENERATED: 'BILL_GENERATED',
  WAITER_REVISION_REQUIRED: 'WAITER_REVISION_REQUIRED',
  PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
  CLOSED: 'CLOSED'
});

const AllowedMilestoneTransitions = {
  [SessionMilestones.GUESTS_SEATED]: [SessionMilestones.ORDERS_STARTED, SessionMilestones.ORDERS_CONFIRMED, SessionMilestones.BILL_GENERATED, SessionMilestones.CLOSED],
  [SessionMilestones.ORDERS_STARTED]: [SessionMilestones.ORDERS_CONFIRMED, SessionMilestones.BILL_GENERATED, SessionMilestones.CLOSED],
  [SessionMilestones.ORDERS_CONFIRMED]: [SessionMilestones.KITCHEN_UPDATES, SessionMilestones.BILL_GENERATED, SessionMilestones.CLOSED],
  [SessionMilestones.KITCHEN_UPDATES]: [SessionMilestones.BILL_GENERATED, SessionMilestones.CLOSED],
  [SessionMilestones.BILL_GENERATED]: [SessionMilestones.WAITER_REVISION_REQUIRED, SessionMilestones.ORDERS_STARTED, SessionMilestones.ORDERS_CONFIRMED, SessionMilestones.PAYMENT_RECEIVED, SessionMilestones.CLOSED],
  [SessionMilestones.WAITER_REVISION_REQUIRED]: [SessionMilestones.ORDERS_STARTED, SessionMilestones.ORDERS_CONFIRMED, SessionMilestones.BILL_GENERATED, SessionMilestones.CLOSED],
  [SessionMilestones.PAYMENT_RECEIVED]: [SessionMilestones.CLOSED],
  [SessionMilestones.CLOSED]: []
};

class SessionStateMachine {
  /**
   * Empty-session close is a guarded recovery action for a mistaken table tap.
   * It must never discard an order, unsent waiter draft, bill revision, invoice,
   * or payment. Paid sessions continue through the existing close lifecycle.
   */
  /**
   * Reconcile operational and financial records before allowing an empty-session
   * close. Historical order/ticket rows are retained; only live billable lines
   * prevent closure. Financial documents always require the normal cashier flow.
   */
  getEmptySessionCloseStatus(sessionId, tenantId = null, draftItems = null) {
    const session = sessionModel.getSession(sessionId, tenantId);
    if (!session) return { canClose: false, reason: 'Session not found.' };
    if (session.status === SessionMilestones.PAYMENT_RECEIVED) return { canClose: false, reason: 'Use the paid-session close action.' };
    if ([SessionMilestones.BILL_GENERATED, 'CLOSED'].includes(String(session.status || '').toUpperCase())
      || ['GENERATED', 'PAID'].includes(String(session.billStatus || '').toUpperCase())) {
      return { canClose: false, reason: 'This session has entered the billing or settlement workflow.' };
    }

    const id = session.id || session.sessionId;
    const targetTenantId = session.tenantId || session.tenant_id || tenantId || null;
    const sameSession = row => row && (
      row.sessionId === id || row.session_id === id || row.sourceSessionId === id
      || row.data?.sessionId === id || row.data?.session_id === id
    );
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    const rows = name => {
      const local = offlineStore.getCollection(name, targetTenantId) || [];
      const cloud = dg?.getCachedCollection?.(name, targetTenantId) || [];
      const byId = new Map();
      [...local, ...cloud].filter(Boolean).forEach(row => byId.set(row.id || row.invoiceId || row.paymentId || row.ticketId || JSON.stringify(row), row));
      return Array.from(byId.values()).filter(sameSession);
    };

    const drafts = offlineStore.getCollection('order_drafts') || {};
    const draft = drafts && !Array.isArray(drafts) ? drafts[id] : null;
    const pendingDraft = Array.isArray(draftItems) ? draftItems : (Array.isArray(draft?.items) ? draft.items : []);
    if (pendingDraft.length) return { canClose: false, reason: 'This session has unsent draft items. Remove them before closing.' };

    const removed = status => ['CANCELLED', 'VOIDED', 'TRANSFERRED_OUT', 'REJECTED'].includes(String(status || '').toUpperCase());
    const orders = rows('orders');
    const activeOrder = orders.find(order => (order.items || []).some(item => {
      const status = item.itemStatus || item.status || order.orderStatus || order.status || 'CONFIRMED';
      return !removed(status);
    }));
    if (activeOrder) return { canClose: false, reason: 'This session still has active order items. Cancel or transfer them before closing.' };

    // Ticket rows can exist both standalone and embedded in orders. Reconcile
    // both representations and deduplicate by stable ticket identity.
    const ticketMap = new Map();
    [...rows('tickets'), ...orders.flatMap(order => Array.isArray(order.tickets) ? order.tickets : (order.data?.tickets || []))]
      .filter(ticket => ticket && (ticket.sessionId === id || ticket.session_id === id || ticket.data?.sessionId === id || ticket.data?.session_id === id))
      .forEach(ticket => ticketMap.set(ticket.ticketId || ticket.id || JSON.stringify(ticket), ticket));
    const activeTicket = Array.from(ticketMap.values()).find(ticket => {
      if (removed(ticket.status)) return false;
      return (ticket.items || []).some(item => {
        const status = item.itemStatus || item.status || ticket.status || 'QUEUED';
        return !removed(status);
      });
    });
    if (activeTicket) return { canClose: false, reason: 'This session still has active KOT/BOT items. Resolve them before closing.' };

    if (billRevisionModel.getRevisionsForSession(id, targetTenantId).length) {
      return { canClose: false, reason: 'This session has a bill revision. Use the normal billing and payment workflow.' };
    }
    if (rows('invoices').length) return { canClose: false, reason: 'This session has an invoice and cannot be closed as empty.' };
    if (rows('payments').length) return { canClose: false, reason: 'This session has payment activity and cannot be closed as empty.' };

    return { canClose: true, reason: null };
  }

  _getEmptySessionCloseBlocker(session) {
    const result = this.getEmptySessionCloseStatus(session.id || session.sessionId, session.tenantId || session.tenant_id);
    return result.canClose ? null : result.reason;
  }

  /**
   * Advance session to a new operational milestone.
   */
  async transitionMilestone(sessionId, newMilestone, actorId = 'SYSTEM') {
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    let session;
    try {
      session = dg?.authoritativeMode ? await dg.getById('table_sessions', sessionId, null) : sessionModel.getSession(sessionId);
    } catch (error) {
      return { success: false, error: 'SUPABASE_SESSION_READ_FAILED: ' + error.message };
    }
    if (!session) return { success: false, error: 'Session not found' };

    const currentMilestone = session.status;
    if (currentMilestone === newMilestone) return { success: true, session };
    if (newMilestone === SessionMilestones.CLOSED && currentMilestone !== SessionMilestones.PAYMENT_RECEIVED) {
      // Reconcile server collections before allowing an empty-session close.
      const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
      if (dg?.authoritativeMode) {
        try {
          for (const collection of ['orders', 'table_sessions', 'bill_revisions', 'invoices', 'payments', 'commercial_waivers']) {
            await dg.getCollection(collection, session.tenantId || session.tenant_id || null);
          }
        } catch (error) {
          return { success: false, error: 'Supabase could not verify this session. Refresh the connection and retry. ' + error.message };
        }
      }
      const blocker = this._getEmptySessionCloseBlocker(session);
      if (blocker) return { success: false, error: blocker };
    }

    const allowed = AllowedMilestoneTransitions[currentMilestone] || [];
    if (!allowed.includes(newMilestone)) {
      return { 
        success: false, 
        error: `Invalid milestone transition from ${currentMilestone} to ${newMilestone}` 
      };
    }

    const extraUpdates = {};
    if (newMilestone === SessionMilestones.BILL_GENERATED) extraUpdates.billStatus = 'GENERATED';
    if (newMilestone === SessionMilestones.WAITER_REVISION_REQUIRED) extraUpdates.billStatus = 'RECALLED';
    if (newMilestone === SessionMilestones.PAYMENT_RECEIVED) extraUpdates.billStatus = 'PAID';

    let updated;
    try { updated = await sessionModel.updateSession(sessionId, { status: newMilestone, ...extraUpdates }, session.tenantId || session.tenant_id || null); }
    catch (error) { return { success: false, error: 'SESSION_NOT_SAVED_TO_SUPABASE: ' + error.message }; }
    if (!updated) return { success: false, error: 'Session could not be updated' };

    if (newMilestone === SessionMilestones.BILL_GENERATED) {
      tableStateMachine.transitionTableState(updated.tableNumber, PhysicalTableStates.PAYMENT_PENDING);
    } else if (newMilestone === SessionMilestones.WAITER_REVISION_REQUIRED) {
      tableStateMachine.transitionTableState(updated.tableNumber, PhysicalTableStates.ORDER_IN_PROGRESS);
    } else if (newMilestone === SessionMilestones.PAYMENT_RECEIVED) {
      tableStateMachine.transitionTableState(updated.tableNumber, PhysicalTableStates.PAID_CLEARING);
    } else if (newMilestone === SessionMilestones.CLOSED) {
      tableStateMachine.transitionTableState(updated.tableNumber, PhysicalTableStates.CLEANING);
    }

    // Publish platform event
    platformEventBus.publish('session:milestone:changed', {
      sessionId: updated.id,
      tableNumber: updated.tableNumber,
      previousMilestone: currentMilestone,
      newMilestone,
      correlationId: updated.correlationId,
      actorId,
      timestamp: updated.lastActivityAt
    });

    return { success: true, session: updated };
  }

  /**
   * Cashier Action: Recall bill snapshot to Waiter for order modifications.
   */
  async recallBill(sessionId, reason = 'Waiter Item Modification Required', actorId = 'CASHIER') {
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    let session;
    try { session = dg?.authoritativeMode ? await dg.getById('table_sessions', sessionId, null) : sessionModel.getSession(sessionId); }
    catch (error) { return { success: false, error: 'SUPABASE_SESSION_READ_FAILED: ' + error.message }; }
    if (!session) return { success: false, error: 'Session not found' };
    
    // 1. Mark the bill snapshot recalled using the session's authoritative tenant.
    // Do not unlock the session if the revision-level recall did not succeed:
    // the waiter editor and resubmission guard both depend on this ledger state.
    const recallResult = await billRevisionModel.markRevisionRecalled(
      sessionId, reason, actorId, session.tenantId || session.tenant_id || null
    );
    if (!recallResult || !recallResult.success) {
      return { success: false, error: (recallResult && recallResult.error) || 'BILL_REVISION_RECALL_FAILED' };
    }

    // 2. Transition session milestone to WAITER_REVISION_REQUIRED
    const updated = await sessionModel.updateSession(sessionId, { status: SessionMilestones.WAITER_REVISION_REQUIRED, billStatus: 'DRAFT' }, session.tenantId || session.tenant_id || null);

    // 3. Unlock physical table state back to ORDER_IN_PROGRESS
    tableStateMachine.transitionTableState(updated.tableNumber, PhysicalTableStates.ORDER_IN_PROGRESS);

    const now = new Date().toISOString();

    platformEventBus.publish('session:milestone:changed', {
      sessionId: updated.id,
      tableNumber: updated.tableNumber,
      previousMilestone: SessionMilestones.BILL_GENERATED,
      newMilestone: SessionMilestones.WAITER_REVISION_REQUIRED,
      actorId,
      timestamp: now
    });

    platformEventBus.publish('bill:recalled', {
      sessionId: updated.id,
      tableNumber: updated.tableNumber,
      reason,
      actorId,
      timestamp: now
    });

    return { success: true, session: updated };
  }

  /**
   * Cashier-Only Action: Re-open a finalised bill (reverts BILL_GENERATED -> ORDERS_STARTED)
   */
  async reopenBill(sessionId, actorId = 'CASHIER') {
    return this.recallBill(sessionId, 'Cashier Re-opened Bill', actorId);
  }
}

export const sessionStateMachine = new SessionStateMachine();
