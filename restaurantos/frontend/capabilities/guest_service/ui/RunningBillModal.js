/**
 * Capability Group 3 & 5 - Itemized Running Bill & Cashier Finalization Modal
 * Displays real-time itemized order breakdown, GST calculation, running totals, and bill finalization dispatcher.
 */

import { sessionStateMachine, SessionMilestones } from '../../../../../businessos/platform/session/sessionStateMachine.js';
import { tableStateMachine, PhysicalTableStates } from '../../../../../businessos/platform/table_state/tableStateMachine.js';
import { sessionProjectionService } from '../../../../../businessos/platform/session/sessionProjectionService.js';
import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';
import { billRevisionModel } from '../../../../../businessos/platform/billing/billRevisionModel.js';

export class RunningBillModal {
  constructor({ sessionId, onClose, onAddMore, onBillFinalized }) {
    this.sessionId = sessionId;
    this.onClose = onClose;
    this.onAddMore = onAddMore;
    this.onBillFinalized = onBillFinalized;
    this.modalEl = null;
    this.editableItems = null;
  }

  render() {
    this.modalEl = document.createElement('div');
    this.modalEl.className = 'lock-screen-overlay animate-fade-in';
    this.modalEl.style.zIndex = '99999';
    this.modalEl.style.display = 'flex';
    this.modalEl.style.alignItems = 'center';
    this.modalEl.style.justifyContent = 'center';

    this.updateContent();
    return this.modalEl;
  }

  updateContent() {
    const proj = sessionProjectionService.getSessionProjection(this.sessionId);
    if (!proj) {
      this.modalEl.innerHTML = `<div class="card" style="padding:20px;">Session not found.</div>`;
      return;
    }

    const latestRevision = billRevisionModel.getLatestRevisionForSession(this.sessionId, proj.tenantId || null);
    const isRecalled = proj.status === SessionMilestones.WAITER_REVISION_REQUIRED
      || String(latestRevision && (latestRevision.revisionStatus || latestRevision.status) || '').toUpperCase() === 'RECALLED';
    const canEditRecalled = !!(isRecalled && latestRevision
      && String(latestRevision.invoiceStatus || '').toUpperCase() !== 'ISSUED'
      && !latestRevision.invoiceNumber
      && String(latestRevision.paymentStatus || 'UNPAID').toUpperCase() === 'UNPAID');
    const isFinalized = proj.status === SessionMilestones.BILL_GENERATED || proj.billStatus === 'GENERATED';
    if (canEditRecalled && !Array.isArray(this.editableItems)) {
      this.editableItems = (proj.itemizedList || []).map(item => ({ ...item, quantity: Number(item.quantity || 1), price: Number(item.price || 0), lineTotal: Number(item.price || 0) * Number(item.quantity || 1) }));
    }
    if (!canEditRecalled) this.editableItems = null;
    const displayedItems = canEditRecalled ? this.editableItems : (proj.itemizedList || []);
    let displayTotals = proj;
    if (canEditRecalled) {
      try { displayTotals = billRevisionModel.previewRevisionTax({ items: displayedItems, discountRecords: latestRevision.discountRecords || [] }, false, latestRevision.tenantId || latestRevision.tenant_id); }
      catch (error) { console.warn('[RunningBillModal] Recalled bill preview failed:', error); }
    }
    const lineTaxById = new Map();
    (displayTotals.fiscalSections || []).forEach(sec => {
      (sec.items || []).forEach(li => {
        if (li && li.lineItemId) lineTaxById.set(String(li.lineItemId), li);
      });
    });

    this.modalEl.innerHTML = `
      <div class="card animate-fade-in" style="max-width:540px; width:92%; max-height:90vh; display:flex; flex-direction:column; padding:0; overflow:hidden; background:var(--bg-surface-1); border:1px solid var(--border-subtle); box-shadow:var(--shadow-xl);">
        
        <!-- HEADER -->
        <div style="background:var(--bg-surface-2); padding:16px 20px; border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center;">
          <div>
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">
              ANCHOR RESTAURANT OS • ${canEditRecalled ? 'RECALLED BILL — EDITING' : (isFinalized ? 'OFFICIAL TAX INVOICE' : 'RUNNING BILL SUMMARY')}
            </div>
            <h2 style="font-size:1.4rem; margin:2px 0 0; color:var(--text-primary);">
              Table ${proj.tableNumber} Service <span style="font-size:0.85rem; color:var(--text-muted); font-weight:400;">(${proj.tableCode})</span>
            </h2>
          </div>
          <button id="btn-close-bill-modal" class="btn-secondary" style="padding:4px 10px; font-size:1.1rem; cursor:pointer;">✕</button>
        </div>

        <!-- BODY SCROLLABLE -->
        <div style="padding:20px; overflow-y:auto; flex:1; display:flex; flex-direction:column; gap:16px;">
          
          <!-- META METRICS STRIP -->
          <div style="display:flex; justify-content:space-between; font-size:0.85rem; background:var(--bg-app); padding:10px 14px; border-radius:6px; border:1px solid var(--border-subtle);">
            <div>
              <span style="color:var(--text-muted);">Session ID:</span> <strong>${proj.sessionId}</strong><br/>
              <span style="color:var(--text-muted);">Waiter:</span> <strong>${proj.waiter.name}</strong>
            </div>
            <div style="text-align:right;">
              <span style="color:var(--text-muted);">Orders Placed:</span> <strong>${proj.orderCount} Orders</strong><br/>
              <span style="color:var(--text-muted);">Elapsed Time:</span> <strong>${proj.elapsedTime}</strong>
            </div>
          </div>

          <!-- KOT & LIFECYCLE TRANSPARENCY STRIP -->
          <div style="background:var(--bg-surface-2); padding:10px 14px; border-radius:6px; border:1px solid var(--border-subtle); font-size:0.8rem; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <div>
              <span style="color:var(--text-muted); font-weight:700;">KOT Kitchen Readiness:</span> 
              ${(proj.readyItems && proj.readyItems.length > 0) ? `<span class="badge badge-success" style="margin-left:4px;">🟢 ${proj.readyItems.length} Items READY</span>` : '<span class="badge badge-info" style="margin-left:4px;">🍳 Kitchen Active</span>'}
            </div>
            <div style="color:var(--text-secondary); font-size:0.75rem;">
              ℹ️ <strong>Zero KOT Blocking:</strong> Bill finalisation is independent of KOT status and directly updates table state to 🟡 <strong>PAYMENT PENDING</strong>.
            </div>
          </div>

          ${canEditRecalled ? `
            <div class="card" style="background:#f59e0b15; border:1px solid #f59e0b; padding:10px 14px; border-radius:6px; font-size:0.85rem; color:var(--text-primary); font-weight:700;">
              🟡 Cashier recalled this bill. Adjust quantities or remove lines below, then resend the revised bill for cashier review. Add new items using Add More Items.
            </div>
          ` : ''}
          ${isFinalized ? `
            <div class="card" style="background:#10b98115; border:1px solid #10b981; padding:10px 14px; border-radius:6px; font-size:0.85rem; color:#10b981; font-weight:700; display:flex; align-items:center; gap:8px;">
              <span>✅</span> Bill Finalised & Dispatched to Cashier Station! (PAYMENT PENDING)
            </div>
          ` : ''}

          <!-- ITEMIZED ORDERS TABLE -->
          <div>
            <div style="font-size:0.8rem; font-weight:700; text-transform:uppercase; color:var(--text-muted); margin-bottom:8px;">
              Itemized Order Breakdown (${proj.itemizedList ? proj.itemizedList.length : 0} Items)
            </div>
            
            ${(proj.itemizedList && proj.itemizedList.length > 0) ? `
              <table style="width:100%; border-collapse:collapse; font-size:0.85rem;">
                <thead><tr style="border-bottom:2px solid var(--border-subtle); text-align:left; color:var(--text-secondary); font-size:0.75rem;">
                  <th style="padding:6px 4px;">Item</th><th style="padding:6px 4px; text-align:center;">Qty</th><th style="padding:6px 4px; text-align:right;">Price</th><th style="padding:6px 4px; text-align:right;">Amount</th>
                  ${canEditRecalled ? '<th style="padding:6px 4px; text-align:right;">Edit</th>' : ''}
                </tr></thead><tbody>
                  ${displayedItems.map((item, index) => {
                    const lineKey = String(item.lineItemId || item.lineId || item.id || '');
                    const taxLine = lineKey ? lineTaxById.get(lineKey) : null;
                    const offerDiscount = Number(taxLine?.lineDiscount || 0);
                    const snapLabel = item.offerLabel || item.offer_label
                      || (Array.isArray(item.offerSnapshots) ? item.offerSnapshots.map(s => s.label || s.offerName).filter(Boolean).join(' + ') : '')
                      || '';
                    const grossAmount = Number(item.lineTotal || 0);
                    const netAmount = Math.max(0, Math.round((grossAmount - offerDiscount) * 100) / 100);
                    return `
                    <tr style="border-bottom:1px solid var(--border-subtle);">
                      <td style="padding:8px 4px;"><div style="font-weight:600;">${item.name || item.itemName}</div>${item.status ? `<span class="badge" style="font-size:0.65rem;">${item.status}</span>` : ''}${offerDiscount > 0 ? `<div style="font-size:0.68rem; color:#10b981; font-weight:700; margin-top:2px;">🏷️ ${snapLabel || 'Offer'} −₹${offerDiscount.toFixed(2)}</div>` : ''}</td>
                      <td style="padding:8px 4px; text-align:center; font-weight:700;">${item.quantity}</td>
                      <td style="padding:8px 4px; text-align:right;">₹${Number(item.price || 0).toFixed(2)}</td>
                      <td style="padding:8px 4px; text-align:right; font-weight:700;">${offerDiscount > 0 ? `<span style="text-decoration:line-through; opacity:.6; font-weight:400;">₹${grossAmount.toFixed(2)}</span><br/>₹${netAmount.toFixed(2)}` : `₹${grossAmount.toFixed(2)}`}</td>
                      ${canEditRecalled ? `<td style="padding:6px 4px; text-align:right; white-space:nowrap;">
                        <button type="button" class="btn-recalled-qty-minus" data-index="${index}" aria-label="Decrease quantity">−</button>
                        <button type="button" class="btn-recalled-qty-plus" data-index="${index}" aria-label="Increase quantity">+</button>
                        <button type="button" class="btn-recalled-remove" data-index="${index}" aria-label="Remove item" style="color:#ef4444;">✕</button>
                      </td>` : ''}
                    </tr>`;
                  }).join('')}
                </tbody></table>
            ` : `
              <div style="text-align:center; padding:20px; color:var(--text-muted); font-size:0.85rem;">
                No items have been confirmed for this table yet.
              </div>
            `}
          </div>

          <!-- FINANCIAL RUNNING TOTALS & TAX BREAKDOWN -->
          <div style="background:var(--bg-surface-2); padding:14px; border-radius:6px; border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:6px; font-size:0.9rem;">
            <div style="display:flex; justify-content:space-between;">
              <span style="color:var(--text-muted);">Items Subtotal:</span>
              <strong>₹${Number(displayTotals.grossSales || displayTotals.subtotal || displayTotals.taxableAmount || 0).toFixed(2)}</strong>
            </div>
            ${Number(displayTotals.discountsTotal || 0) > 0 ? `
              <div style="display:flex; justify-content:space-between; color:#10b981; font-weight:700;">
                <span>Offer Discounts:</span>
                <strong>−₹${Number(displayTotals.discountsTotal || 0).toFixed(2)}</strong>
              </div>
            ` : ''}
            ${(() => {
              const secs = (displayTotals.fiscalSections || []).filter(s => s && Array.isArray(s.items) && s.items.length > 0);
              if (secs.length === 0) {
                return `
                  <div style="display:flex; justify-content:space-between; font-size:0.8rem; color:var(--text-secondary);">
                    <span>CGST:</span><span>₹${(displayTotals.cgstAmount || 0).toFixed(2)}</span>
                  </div>
                  <div style="display:flex; justify-content:space-between; font-size:0.8rem; color:var(--text-secondary);">
                    <span>SGST:</span><span>₹${(displayTotals.sgstAmount || 0).toFixed(2)}</span>
                  </div>`;
              }
              return secs.map(s => {
                const taxStr = (s.taxLines || []).map(t => `${t.type === 'LIQUOR_VAT' ? 'VAT' : t.type} ${t.rate}%`).join(' + ');
                return `
                  <div style="border:1px solid var(--border-subtle); border-radius:6px; padding:8px 10px; margin-top:2px; background:var(--bg-app);">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                      <span style="font-size:0.72rem; font-weight:800; text-transform:uppercase; color:${s.section === 'BAR' ? '#f59e0b' : 'var(--accent-primary)'};">${s.section === 'BAR' ? '🍸' : '🍽️'} ${s.label}</span>
                      <span style="font-size:0.65rem; color:var(--text-muted);">${taxStr}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; font-size:0.78rem; color:var(--text-secondary); margin-top:4px;">
                      <span>Subtotal</span><span>₹${(s.subtotal || 0).toFixed(2)}</span>
                    </div>
                    ${Number(s.discounts || 0) > 0 ? `
                    <div style="display:flex; justify-content:space-between; font-size:0.78rem; color:#10b981;">
                      <span>Offer Discounts</span><span>−₹${Number(s.discounts || 0).toFixed(2)}</span>
                    </div>` : ''}
                    ${(s.taxLines || []).map(t => `
                      <div style="display:flex; justify-content:space-between; font-size:0.78rem; color:var(--text-secondary);">
                        <span>${t.type === 'LIQUOR_VAT' ? 'VAT' : t.type} (${t.rate}%)</span><span>₹${(t.amount || 0).toFixed(2)}</span>
                      </div>`).join('')}
                    ${(s.charges || []).map(c => `
                      <div style="display:flex; justify-content:space-between; font-size:0.78rem; color:var(--text-secondary);">
                        <span>${String(c.type || '').replace('_', ' ')} (${c.rate}%)</span><span>₹${(c.amount || 0).toFixed(2)}</span>
                      </div>`).join('')}
                    <div style="display:flex; justify-content:space-between; font-size:0.85rem; font-weight:800; color:var(--text-primary); margin-top:4px;">
                      <span>Section Total</span><span>₹${(s.sectionTotal || 0).toFixed(2)}</span>
                    </div>
                  </div>`;
              }).join('');
            })()}
            <div style="border-top:1px dashed var(--border-subtle); margin-top:4px; padding-top:8px; display:flex; justify-content:space-between; font-size:1.1rem; font-weight:800; color:var(--accent-primary);">
              <span>Grand Total:</span>
              <span>₹${(displayTotals.grandTotal || 0).toFixed(2)}</span>
            </div>
          
            <!-- TABLE LIFECYCLE & CASHIER CONTROLS STRIP (FOR FINALIZED BILLS) -->
            ${isFinalized ? `
              <div style="background:var(--bg-app); border:1px solid var(--border-subtle); padding:12px; border-radius:6px; display:flex; flex-direction:column; gap:8px;">
                <div style="font-size:0.75rem; font-weight:700; color:var(--text-muted); text-transform:uppercase;">
                  🏷️ Table Status & Cashier Lifecycle Actions
                </div>
                <div style="display:flex; gap:8px; flex-wrap:wrap;">
                  <button id="btn-settle-payment-cashier" class="btn-primary" style="padding:6px 12px; font-size:0.8rem; font-weight:700; background:#10b981; color:#000;">
                    💵 Mark Payment Settled & Received (Cashier)
                  </button>
                  <button id="btn-mark-cleaning" class="btn-secondary" style="padding:6px 12px; font-size:0.8rem; font-weight:700;">
                    🧹 Mark Table Needs Cleaning
                  </button>
                  <button id="btn-mark-available" class="btn-secondary" style="padding:6px 12px; font-size:0.8rem; font-weight:700; color:var(--status-success);">
                    🟢 Mark Table Available & Vacant
                  </button>
                  <button id="btn-reopen-bill-cashier" class="btn-secondary" style="padding:6px 12px; font-size:0.8rem; font-weight:700; color:var(--accent-primary);">
                    🔓 Re-open Finalised Bill (Cashier)
                  </button>
                </div>
              </div>
            ` : ''}
          </div>

        </div>

        <!-- FOOTER ACTION BAR -->
        <div style="background:var(--bg-surface-2); padding:14px 20px; border-top:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <button id="btn-add-more-items" class="btn-secondary" ${isFinalized ? 'disabled title="Bill is finalised. Only Cashier can re-open to add items."' : ''} style="font-weight:600; font-size:0.85rem; opacity:${isFinalized ? 0.5 : 1};">
            ➕ Add More Items
          </button>

          <div style="display:flex; gap:10px;">
            <button id="btn-print-slip" class="btn-secondary" style="font-weight:600; font-size:0.85rem;">
              🖨️ Print Slip
            </button>

            ${canEditRecalled ? `
              <button id="btn-resubmit-recalled-bill" class="btn-primary" style="padding:8px 16px; font-weight:700; font-size:0.9rem; background:var(--accent-primary);" ${displayedItems.length === 0 ? 'disabled' : ''}>↗ Resend Revised Bill for Review</button>
            ` : (!isFinalized ? `
              <button id="btn-finalise-cashier" class="btn-primary" style="padding:8px 16px; font-weight:700; font-size:0.9rem; background:var(--accent-primary);">
                🧾 Finalise & Send to Cashier →
              </button>
            ` : `
              <button id="btn-done-bill" class="btn-primary" style="padding:8px 16px; font-weight:700; font-size:0.9rem;">
                Done / Close
              </button>
            `)}
          </div>
        </div>

      </div>
    `;

    this.bindEvents(proj);
  }

  _changeRecalledQuantity(index, delta) {
    if (!Array.isArray(this.editableItems) || !this.editableItems[index]) return;
    const item = this.editableItems[index], quantity = Number(item.quantity || 1) + delta;
    if (quantity <= 0) this.editableItems.splice(index, 1);
    else { item.quantity = quantity; item.lineTotal = Math.round(Number(item.price || 0) * quantity * 100) / 100; }
    this.updateContent();
  }

  _resubmitRecalledBill(proj) {
    const latest = billRevisionModel.getLatestRevisionForSession(this.sessionId, proj.tenantId || null), waiter = proj.waiter || {};
    let result;
    try {
      result = billRevisionModel.resubmitRecalledRevision({
        sessionId: this.sessionId, items: this.editableItems || [],
        waiterId: waiter.id || (latest && latest.waiterId) || 'emp-waiter',
        waiterName: waiter.name || (latest && latest.waiterName) || 'Staff',
        tenantId: proj.tenantId || (latest && latest.tenantId)
      });
    } catch (error) { alert('Could not submit revised bill: ' + error.message); return; }
    if (!result || !result.success) { alert('Could not submit revised bill: ' + ((result && result.error) || 'UNKNOWN_ERROR')); return; }
    const transition = sessionStateMachine.transitionMilestone(this.sessionId, SessionMilestones.BILL_GENERATED, waiter.id || 'WAITER');
    if (!transition || !transition.success) { alert('Revised bill created, but session transition failed: ' + ((transition && transition.error) || 'UNKNOWN_ERROR')); return; }
    tableStateMachine.transitionTableState(proj.tableNumber, PhysicalTableStates.PAYMENT_PENDING);
    platformEventBus.publish('bill:finalized', {
      sessionId: this.sessionId, tableNumber: proj.tableNumber, tableCode: proj.tableCode,
      billNumber: result.revision.billNumber, revisionNumber: result.revision.revisionNumber,
      subtotal: result.revision.subtotal, grandTotal: result.revision.grandTotal,
      itemizedList: this.editableItems, waiterName: waiter.name || 'Staff', timestamp: new Date().toISOString()
    });
    const dg = (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) ? window.__APP__.platform.dataGateway : null;
    if (dg && typeof dg.flushOfflineQueue === 'function') dg.flushOfflineQueue().catch(() => {});
    alert('Revised bill (Revision ' + result.revision.revisionNumber + ') sent back to Cashier for review.');
    this.modalEl.remove();
    if (this.onBillFinalized) this.onBillFinalized(result.revision);
    if (this.onClose) this.onClose();
  }

  bindEvents(proj) {
    this.modalEl.addEventListener('click', (e) => {
      if (e.target === this.modalEl) {
        this.modalEl.remove();
        if (this.onClose) this.onClose();
      }
    });

    const closeBtn = this.modalEl.querySelector('#btn-close-bill-modal');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        this.modalEl.remove();
        if (this.onClose) this.onClose();
      });
    }

    const addMoreBtn = this.modalEl.querySelector('#btn-add-more-items');
    if (addMoreBtn) {
      addMoreBtn.addEventListener('click', () => {
        if (proj.status === SessionMilestones.BILL_GENERATED) {
          alert('🔒 Bill for this table is finalised and sent to Cashier. Only Cashier can re-open the bill to add or edit items.');
          return;
        }
        this.modalEl.remove();
        if (this.onClose) this.onClose();
        if (this.onAddMore) this.onAddMore();
      });
    }

    if (this.editableItems) {
      this.modalEl.querySelectorAll('.btn-recalled-qty-plus').forEach(button => button.addEventListener('click', () => this._changeRecalledQuantity(Number(button.dataset.index), 1)));
      this.modalEl.querySelectorAll('.btn-recalled-qty-minus').forEach(button => button.addEventListener('click', () => this._changeRecalledQuantity(Number(button.dataset.index), -1)));
      this.modalEl.querySelectorAll('.btn-recalled-remove').forEach(button => button.addEventListener('click', () => { this.editableItems.splice(Number(button.dataset.index), 1); this.updateContent(); }));
    }
    const resubmitBtn = this.modalEl.querySelector('#btn-resubmit-recalled-bill');
    if (resubmitBtn) resubmitBtn.addEventListener('click', () => this._resubmitRecalledBill(proj));

    const printBtn = this.modalEl.querySelector('#btn-print-slip');
    if (printBtn) {
      printBtn.addEventListener('click', () => {
        alert(`Printing running bill slip for Table ${proj.tableNumber} (Subtotal: ₹${(proj.subtotal || 0).toFixed(2)}, Tax: ₹${(proj.taxAmount || 0).toFixed(2)}, Grand Total: ₹${(proj.grandTotal || 0).toFixed(2)})`);
      });
    }

    const finaliseBtn = this.modalEl.querySelector('#btn-finalise-cashier');
    if (finaliseBtn) {
      finaliseBtn.addEventListener('click', () => {
        if (!proj.itemizedList || proj.itemizedList.length === 0) {
          alert('⚠️ Cannot generate bill: There are no billable items recorded for this table session.');
          return;
        }

        let rev;
        try {
          rev = billRevisionModel.createRevision({
            sessionId: this.sessionId,
            tableNumber: proj.tableNumber,
            tableCode: proj.tableCode,
            items: proj.itemizedList,
            subtotal: proj.subtotal,
            waiterId: proj.waiter ? proj.waiter.id : 'emp-waiter',
            waiterName: proj.waiter ? proj.waiter.name : 'Staff',
            includeServiceCharge: false,
            billingSource: 'WAITER'
          });
        } catch (err) {
          alert(`⚠️ Bill generation blocked: ${err.message}`);
          return;
        }

        sessionStateMachine.transitionMilestone(this.sessionId, SessionMilestones.BILL_GENERATED);
        tableStateMachine.transitionTableState(proj.tableNumber, PhysicalTableStates.PAYMENT_PENDING);

        platformEventBus.publish('bill:finalized', {
          sessionId: this.sessionId,
          tableNumber: proj.tableNumber,
          tableCode: proj.tableCode,
          billNumber: rev.billNumber,
          revisionNumber: rev.revisionNumber,
          subtotal: rev.subtotal,
          cgstAmount: rev.cgstAmount,
          sgstAmount: rev.sgstAmount,
          serviceChargeAmount: rev.serviceChargeAmount,
          grandTotal: rev.grandTotal,
          itemizedList: proj.itemizedList,
          waiterName: proj.waiter ? proj.waiter.name : 'Staff',
          timestamp: new Date().toISOString()
        });

        alert(`Bill for Table ${proj.tableNumber} (Revision ${rev.revisionNumber} - Total: ₹${(rev.grandTotal || 0).toFixed(2)}) has been finalised and sent to Cashier! Table status set to PAYMENT_PENDING.`);

        // Cloud-persistence guarantee: the revision create + session BILL_GENERATED
        // update are fire-and-forget through DataGateway. If the device was briefly
        // offline (or the write failed), DataGateway queued them in offline_journal.
        // Drive that queue now (and once more after the awaited writes settle) so the
        // finalized bill is durably in Supabase and visible to the Cashier on every
        // device immediately, rather than waiting for the 30s periodic sweep.
        const dg = (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform)
          ? window.__APP__.platform.dataGateway : null;
        if (dg && typeof dg.flushOfflineQueue === 'function') {
          dg.flushOfflineQueue().catch(() => {});
          setTimeout(() => dg.flushOfflineQueue().catch(() => {}), 1500);
        }
        if (this.onBillFinalized) this.onBillFinalized();
        this.updateContent();
      });
    }

    const doneBtn = this.modalEl.querySelector('#btn-done-bill');
    if (doneBtn) {
      doneBtn.addEventListener('click', () => {
        this.modalEl.remove();
        if (this.onClose) this.onClose();
      });
    }
  }
}
