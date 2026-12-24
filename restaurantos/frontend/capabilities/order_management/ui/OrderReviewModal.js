/**
 * Capability Group 4 - Order Review & Confirmation Modal
 * Implements Build -> Review -> Confirm workflow.
 * Triggers Automatic Production Routing (PD-010) on confirmation.
 */

import { orderModel } from '../../../../../businessos/platform/ordering/orderModel.js';
import { authEngine } from '../../../../../businessos/platform/authentication/authEngine.js';
import { sessionStateMachine, SessionMilestones } from '../../../../../businessos/platform/session/sessionStateMachine.js';
import { sessionModel } from '../../../../../businessos/platform/session/sessionModel.js';
import { offerModel } from '../../../../../businessos/platform/offers/offerModel.js';
import { evaluateCartOffers, pinOffersOnOrderItems } from '../../../../../businessos/platform/offers/offerEngine.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

export class OrderReviewModal {
  constructor({ sessionId, tableNumber, tableCode = null, draftItems, onClose, onOrderConfirmed, pricingMode = null }) {
    this.sessionId = sessionId;
    this.tableNumber = tableNumber;
    this.tableCode = tableCode;
    this.draftItems = draftItems;
    this.onClose = onClose;
    this.onOrderConfirmed = onOrderConfirmed;
    this.pricingMode = ['AC', 'NON_AC'].includes(String(pricingMode || '').toUpperCase()) ? String(pricingMode).toUpperCase() : null;
    this.modalEl = null;
    this.pendingOrder = null;
    this.orderNote = '';
    this.isSubmitting = false;
  }

  render() {
    this.modalEl = document.createElement('div');
    this.modalEl.className = 'lock-screen-overlay animate-fade-in';
    this.updateContent();
    return this.modalEl;
  }

  _activeOffers() {
    try {
      return offerModel.getActiveOffers();
    } catch (_) {
      return [];
    }
  }

  updateContent() {
    const cartEval = evaluateCartOffers(this.draftItems, this._activeOffers(), new Date(), { pricingMode: this.pricingMode });
    const lineByIndex = new Map(cartEval.lines.map((line) => [line.index, line]));
    const subtotal = cartEval.grossSubtotal;
    const session = authEngine.getCurrentSession();
    const waiterName = session ? session.employeeName : 'Logged In Waiter';

    this.modalEl.innerHTML = `
      <div class="card animate-fade-in" style="max-width:520px; width:100%; padding:var(--space-xl);">
        <div style="margin-bottom:var(--space-md);">
          <div style="font-size:0.75rem; color:var(--text-muted); font-weight:600; text-transform:uppercase;">ORDER CONFIRMATION WORKFLOW</div>
          <h2 style="font-size:1.75rem;">Review Order — Table ${this.tableNumber}</h2>
          <p style="font-size:0.875rem; color:var(--text-muted); margin-top:4px;">Waiter: <strong>${waiterName}</strong> • Session ${this.sessionId}</p>
        </div>

        <!-- Item Breakdown -->
        <div style="background:var(--bg-surface-2); padding:var(--space-md); border-radius:var(--radius-md); max-height:240px; overflow-y:auto; margin-bottom:var(--space-lg);">
          ${this.draftItems.map((it, idx) => {
            const line = lineByIndex.get(idx) || null;
            const lineGross = (it.price || 0) * (it.quantity || 1);
            return `
            <div style="display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px dashed var(--border-subtle);">
              <div>
                <span style="font-weight:600;">${it.quantity}x ${escapeHtml(it.name)}</span>
                ${line && line.label ? `<div style="font-size:0.72rem; color:#065f46; background:#a7f3d0; border:1px solid #34d399; padding:1px 6px; border-radius:10px; font-weight:800; display:inline-block; margin-top:2px;">🏷️ ${escapeHtml(line.label)} −₹${line.totalDiscount.toFixed(2)}</div>` : ''}
                ${it.selectedModifiers && it.selectedModifiers.length ? `<div style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(it.selectedModifiers.join(', '))}</div>` : ''}
                ${it.notes ? `<div style="font-size:0.78rem; color:#fcd34d; font-weight:700; margin-top:2px;">📝 ${escapeHtml(it.notes)}</div>` : ''}
              </div>
              <div style="font-weight:700; text-align:right;">
                ${line && line.totalDiscount > 0 ? `
                  <div style="font-size:0.78rem; color:var(--text-muted); text-decoration:line-through; font-weight:600;">₹${lineGross.toFixed(2)}</div>
                  <div>₹${line.finalLineAmount.toFixed(2)}</div>
                ` : `<div>₹${lineGross.toFixed(2)}</div>`}
              </div>
            </div>`;
          }).join('')}
        </div>

        <!-- Optional Order-Level Note for KOT & BOT -->
        <div style="margin-bottom:var(--space-md);">
          <label for="order-review-note" style="display:block; font-size:0.78rem; font-weight:700; color:var(--text-secondary); margin-bottom:4px;">📝 Order Note for Kitchen / Bar (Optional)</label>
          <input type="text" id="order-review-note" class="input-field" maxlength="200" value="${this.orderNote.replace(/"/g, '&quot;')}" placeholder="e.g. Rush order, serve starters first, extra cutlery..." style="width:100%; box-sizing:border-box;" />
        </div>

        <!-- Automatic Routing Notice (PD-010) -->
        <div class="badge badge-info" style="display:block; padding:10px; margin-bottom:var(--space-lg); font-size:0.8rem; text-align:center;">
          ⚡ <strong>PD-010 Automatic Production Routing:</strong> Food items will automatically dispatch to <strong>KOT (Kitchen)</strong> and Drink items to <strong>BOT (Bar)</strong>.
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
          <span style="font-size:0.9rem; font-weight:600; color:var(--text-secondary);">Gross Subtotal</span>
          <span style="font-size:1rem; font-weight:700;">₹${subtotal.toFixed(2)}</span>
        </div>
        ${cartEval.discountTotal > 0 ? `
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
            <span style="font-size:0.9rem; font-weight:700; color:#059669;">Offer Discounts</span>
            <span style="font-size:1rem; font-weight:800; color:#059669;">−₹${cartEval.discountTotal.toFixed(2)}</span>
          </div>
        ` : ''}
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:var(--space-lg);">
          <span style="font-size:1.1rem; font-weight:600;">Order Total</span>
          <span style="font-size:1.5rem; font-weight:700; color:var(--accent-primary);">₹${cartEval.netSubtotal.toFixed(2)}</span>
        </div>

        <div id="order-confirm-status" role="status" aria-live="polite" style="display:none; margin-bottom:10px; padding:9px 11px; border-radius:7px; font-size:0.82rem;"></div>
        <div style="display:flex; gap:var(--space-md);">
          <button class="btn-secondary" id="btn-cancel-review" style="flex:1;">← Edit Draft</button>
          <button class="btn-primary" id="btn-confirm-order-action" style="flex:2; min-height:44px; padding:12px;">✨ Confirm Order & Dispatch Tickets</button>
        </div>
      </div>
    `;

    this.bindEvents();
  }

  bindEvents() {
    this.modalEl.addEventListener('click', (e) => {
      if (e.target === this.modalEl && !this.isSubmitting && !this.pendingOrder) {
        this.modalEl.remove();
        if (this.onClose) this.onClose();
      }
    });

    this.modalEl.querySelector('#btn-cancel-review').addEventListener('click', () => {
      this.modalEl.remove();
      if (this.onClose) this.onClose();
    });

    const noteInput = this.modalEl.querySelector('#order-review-note');
    if (noteInput) {
      noteInput.addEventListener('input', () => {
        this.orderNote = noteInput.value;
      });
    }

    this.modalEl.querySelector('#btn-confirm-order-action').addEventListener('click', async (event) => {
      if (this.isSubmitting) return;
      this.isSubmitting = true;
      const button = event.currentTarget;
      const status = this.modalEl.querySelector('#order-confirm-status');
      const cancelButton = this.modalEl.querySelector('#btn-cancel-review');
      button.disabled = true;
      button.textContent = 'Sending order…';
      if (cancelButton) cancelButton.disabled = true;
      if (status) {
        status.style.display = 'block';
        status.style.background = 'var(--bg-surface-2)';
        status.style.color = 'var(--text-primary)';
        status.textContent = 'Saving order and dispatching kitchen/bar tickets…';
      }

      try {
        if (!this.pendingOrder) {
          const activeSession = this.sessionId ? sessionModel.getSession(this.sessionId) : null;
          const sessionWaiterId = activeSession?.assignedWaiterId || activeSession?.assigned_waiter_id;
          const currentAuth = authEngine.getCurrentSession();
          const actorId = currentAuth ? currentAuth.employeeId : 'emp-waiter';
          const waiterId = sessionWaiterId || actorId;
          // Pin fresh offer snapshots at confirm time: the guest-facing discount
          // is evaluated once (at order time) and travels with every line to the
          // bill, revision, invoice and LAN server.
          const pinnedItems = pinOffersOnOrderItems(
            this.draftItems,
            this._activeOffers(),
            new Date(),
            { pricingMode: this.pricingMode }
          );
          const subtotal = pinnedItems.reduce((acc, it) => acc + ((it.price || 0) * (it.quantity || 1)), 0);

          // Create once only. If cloud sync fails, retry the same order rather
          // than publishing a second order:confirmed event or duplicating KOT/BOT.
          this.pendingOrder = orderModel.createOrder({
            sessionId: this.sessionId,
            tableNumber: this.tableNumber,
            tableCode: this.tableCode,
            waiterId,
            actorId,
            pricingMode: this.pricingMode,
            items: pinnedItems,
            subtotal,
            notes: String(this.orderNote || '').trim()
          });
        }

        const syncResult = await orderModel.syncConfirmedOrder(this.pendingOrder);
        sessionStateMachine.transitionMilestone(this.sessionId, SessionMilestones.ORDERS_STARTED);

        if (status && syncResult.offline) {
          status.textContent = 'Order saved on this device. Cloud sync is pending until connectivity returns.';
          status.style.background = 'rgba(217,119,6,.16)';
        }
        this.modalEl.remove();
        if (this.onOrderConfirmed) this.onOrderConfirmed(this.pendingOrder);
      } catch (error) {
        console.error('[OrderReviewModal] Order confirmation failed:', error);
        this.isSubmitting = false;
        button.disabled = false;
        button.textContent = 'Retry sending order';
        if (cancelButton) cancelButton.disabled = true;
        if (status) {
          status.style.display = 'block';
          status.style.background = 'rgba(220,38,38,.16)';
          status.style.color = 'var(--text-primary)';
          status.textContent = 'Order was not confirmed in the cloud. Your draft is still here and has not been cleared. Check the connection and tap Retry sending order.';
        }
      }
    });
  }
}
