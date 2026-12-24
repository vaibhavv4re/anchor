/**
 * Capability Group 4 - Order Builder Drawer Component
 *
 * Touch-optimized order builder and cart drawer for Waiters.
 * Manages draft items, quantity increments/decrements (+/-), subtotal, and review modal.
 */

import { offerModel } from '../../../../../businessos/platform/offers/offerModel.js';
import { evaluateCartOffers } from '../../../../../businessos/platform/offers/offerEngine.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

export class OrderBuilderDrawer {
  constructor({ draftItems = [], onUpdateItems, onReviewOrder, pricingMode = null, getOffers = null }) {
    this.draftItems = draftItems || [];
    this.onUpdateItems = onUpdateItems;
    this.onReviewOrder = onReviewOrder;
    this.pricingMode = ['AC', 'NON_AC'].includes(String(pricingMode || '').toUpperCase()) ? String(pricingMode).toUpperCase() : null;
    this.getOffers = getOffers;
    this.container = null;
    this.editingNoteIdx = null;
    // Tablet POS starts with a compact cart summary; the waiter expands it on demand.
    // Desktop presentation is unchanged because collapse styles are tablet-scoped.
    this.isCollapsed = true;
  }

  setDraftItems(draftItems = []) {
    this.draftItems = Array.isArray(draftItems) ? draftItems : [];
    if (this.container) this.updateContent();
  }

  render() {
    this.container = document.createElement('div');
    this.container.className = `card order-builder-drawer animate-fade-in${this.isCollapsed ? ' is-collapsed' : ''}`;
    this.container.style.cssText = 'padding:16px; display:flex; flex-direction:column; background:var(--bg-surface-1); border:1px solid var(--border-subtle); border-radius:8px; width:100%; box-sizing:border-box;';
    this.updateContent();
    return this.container;
  }

  _activeOffers() {
    if (typeof this.getOffers === 'function') {
      try {
        const list = this.getOffers();
        if (Array.isArray(list)) return list;
      } catch (_) { /* fall back to store */ }
    }
    try {
      return offerModel.getActiveOffers();
    } catch (_) {
      return [];
    }
  }

  updateContent() {
    const totalQty = this.draftItems.reduce((acc, it) => acc + (it.quantity || 1), 0);
    const cartEval = evaluateCartOffers(this.draftItems, this._activeOffers(), new Date(), { pricingMode: this.pricingMode });
    const lineByIndex = new Map(cartEval.lines.map((line) => [line.index, line]));
    const subtotal = cartEval.grossSubtotal;

    const itemsHtml = this.draftItems.length ? this.draftItems.map((it, idx) => {
      const line = lineByIndex.get(idx) || null;
      const lineGross = (it.price || 0) * (it.quantity || 1);
      return `
      <div class="draft-line-item animate-fade-in" style="padding:10px 0; border-bottom:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:6px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div style="font-weight:700; font-size:0.95rem; color:var(--text-main); word-break:break-word;">
            ${it.name}
          </div>
          <div style="font-weight:800; font-size:1rem; color:var(--accent-primary); white-space:nowrap; text-align:right;">
            ${line && line.totalDiscount > 0 ? `
              <div style="font-size:0.78rem; color:var(--text-muted); text-decoration:line-through; font-weight:600;">₹${lineGross.toFixed(2)}</div>
              <div>₹${line.finalLineAmount.toFixed(2)}</div>
            ` : `₹${lineGross.toFixed(2)}`}
          </div>
        </div>

        ${line && line.label ? `
          <div style="font-size:0.72rem; color:#065f46; background:#a7f3d0; border:1px solid #34d399; padding:2px 7px; border-radius:12px; font-weight:800; align-self:flex-start;">
            🏷️ ${escapeHtml(line.label)} −₹${line.totalDiscount.toFixed(2)}
          </div>
        ` : ''}

        ${line && line.pendingOffer ? `
          <div style="font-size:0.72rem; color:#92400e; background:#fef3c7; border:1px solid #f59e0b; padding:2px 7px; border-radius:12px; font-weight:800; align-self:flex-start;">
            🏷️ ${escapeHtml(line.pendingOffer.hint)} · ${line.pendingOffer.bundleQty} for ₹${line.pendingOffer.bundleAmount}
          </div>
        ` : ''}

        ${it.selectedModifiers && it.selectedModifiers.length ? `
          <div style="font-size:0.75rem; color:var(--text-muted);">
            ⚡ ${it.selectedModifiers.join(', ')}
          </div>
        ` : ''}

        ${it.notes ? `
          <div style="font-size:0.78rem; color:#fcd34d; background:rgba(245,158,11,0.16); border:1px solid rgba(245,158,11,0.4); padding:3px 8px; border-radius:5px; font-weight:700;">
            📝 ${String(it.notes).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]))}
          </div>
        ` : ''}

        ${this.editingNoteIdx === idx ? `
          <div style="display:flex; flex-direction:column; gap:6px; background:var(--bg-surface-2); padding:8px; border-radius:6px; border:1px solid var(--border-subtle);">
            <div style="display:flex; flex-wrap:wrap; gap:4px;">
              ${['Less Spicy', 'Jain', 'No Onion/Garlic', 'Extra Ice', 'No Ice', 'No Sugar'].map(chip => `
                <button type="button" class="btn-quick-note" data-idx="${idx}" data-chip="${chip}" style="padding:2px 7px; font-size:0.72rem; border-radius:12px; border:1px solid var(--border-subtle); background:var(--bg-surface-1); color:var(--text-secondary); cursor:pointer;">${chip}</button>
              `).join('')}
            </div>
            <div style="display:flex; gap:6px;">
              <input type="text" class="input-field input-item-note" data-idx="${idx}" maxlength="200" value="${String(it.notes || '').replace(/"/g, '&quot;')}" placeholder="Special instruction for Kitchen / Bar..." style="flex:1; padding:6px 8px; font-size:0.8rem;" />
              <button type="button" class="btn-secondary btn-done-note" data-idx="${idx}" style="padding:4px 10px; font-size:0.75rem;">Done</button>
            </div>
          </div>
        ` : ''}

        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:2px;">
          <div style="display:flex; gap:6px; align-items:center; background:var(--bg-surface-2); padding:3px 6px; border-radius:6px; border:1px solid var(--border-subtle);">
            <button class="btn-secondary btn-qty-minus" data-idx="${idx}" style="width:28px; height:28px; min-width:28px; min-height:28px; font-weight:800; font-size:1rem; display:flex; align-items:center; justify-content:center; border-radius:4px; padding:0; cursor:pointer;">-</button>
            <span style="font-weight:700; font-size:0.95rem; min-width:24px; text-align:center; color:var(--text-main);">${it.quantity}</span>
            <button class="btn-secondary btn-qty-plus" data-idx="${idx}" style="width:28px; height:28px; min-width:28px; min-height:28px; font-weight:800; font-size:1rem; display:flex; align-items:center; justify-content:center; border-radius:4px; padding:0; cursor:pointer;">+</button>
          </div>
          <div style="display:flex; gap:8px; align-items:center;">
            <button type="button" class="btn-toggle-note" data-idx="${idx}" style="padding:4px 8px; font-size:0.75rem; border-radius:5px; border:1px solid ${it.notes ? '#f59e0b' : 'var(--border-subtle)'}; color:${it.notes ? '#fcd34d' : 'var(--text-secondary)'}; background:${it.notes ? 'rgba(245,158,11,0.14)' : 'transparent'}; cursor:pointer; font-weight:700;">
              📝 ${it.notes ? 'Edit Note' : 'Note'}
            </button>
            <button class="btn-remove-item" data-idx="${idx}" style="padding:4px 8px; font-size:0.75rem; color:var(--status-danger); background:transparent; cursor:pointer; font-weight:600;">
              ✕ Remove
            </button>
          </div>
        </div>
      </div>
    `;
    }).join('') : `
      <div style="color:var(--text-muted); text-align:center; padding:36px 12px; font-size:0.85rem; background:var(--bg-surface-2); border-radius:6px; border:1px dashed var(--border-subtle);">
        <div style="font-size:2rem; margin-bottom:6px;">🛒</div>
        <div style="font-weight:600; color:var(--text-secondary);">Cart is Empty</div>
        <div style="margin-top:2px; font-size:0.8rem;">Tap any dish on the left to add items to this order.</div>
      </div>
    `;

    this.container.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle); padding-bottom:8px; margin-bottom:10px;">
        <div style="font-size:0.9rem; font-weight:800; text-transform:uppercase; color:var(--text-main); display:flex; align-items:center; gap:6px;">
          <span>🛒</span> Current Order Draft
        </div>
        <div class="drawer-header-actions">
          <span class="badge ${this.draftItems.length ? 'badge-info' : ''}" style="font-size:0.75rem; font-weight:700;">
            ${totalQty} Item${totalQty !== 1 ? 's' : ''}
          </span>
          <span class="drawer-header-total" style="font-size:0.82rem; font-weight:800; color:var(--accent-primary); white-space:nowrap;">
            ₹${cartEval.netSubtotal.toFixed(2)}
          </span>
          <button type="button" class="drawer-cart-toggle" id="btn-toggle-cart" aria-expanded="${!this.isCollapsed}">
            ${this.isCollapsed ? 'View order' : 'Hide order'} <span aria-hidden="true">${this.isCollapsed ? '⌃' : '⌄'}</span>
          </button>
        </div>
      </div>

      <!-- Scrollable Items List -->
      <div id="drawer-items-list" style="max-height:340px; overflow-y:auto; padding-right:2px; display:flex; flex-direction:column; gap:4px;">
        ${itemsHtml}
      </div>

      <!-- Subtotal & Review CTA -->
      <div class="drawer-footer" style="border-top:1px solid var(--border-subtle); padding-top:12px; margin-top:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
          <span style="font-size:0.85rem; font-weight:600; color:var(--text-secondary);">Gross Subtotal:</span>
          <span style="font-size:0.95rem; font-weight:700; color:var(--text-main);">₹${subtotal.toFixed(2)}</span>
        </div>
        ${cartEval.discountTotal > 0 ? `
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
            <span style="font-size:0.85rem; font-weight:700; color:#059669;">Offer Discounts:</span>
            <span style="font-size:0.95rem; font-weight:800; color:#059669;">−₹${cartEval.discountTotal.toFixed(2)}</span>
          </div>
        ` : ''}
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <span style="font-size:0.9rem; font-weight:600; color:var(--text-secondary);">Estimated Total:</span>
          <span style="font-size:1.35rem; font-weight:800; color:var(--accent-primary);">₹${cartEval.netSubtotal.toFixed(2)}</span>
        </div>

        <button class="btn-primary w-full" id="btn-review-order" ${!this.draftItems.length ? 'disabled style="opacity:0.4; cursor:not-allowed; padding:12px; font-weight:700; width:100%; border-radius:6px;"' : 'style="padding:12px; font-weight:700; font-size:0.95rem; width:100%; border-radius:6px; background:var(--accent-primary); color:#000; cursor:pointer;"'}>
          Review & Send Order (${totalQty} Items) →
        </button>
      </div>
    `;

    this.bindEvents();
  }

  bindEvents() {
    const toggleCartBtn = this.container.querySelector('#btn-toggle-cart');
    if (toggleCartBtn) {
      toggleCartBtn.addEventListener('click', () => {
        this.isCollapsed = !this.isCollapsed;
        this.container.classList.toggle('is-collapsed', this.isCollapsed);
        toggleCartBtn.setAttribute('aria-expanded', String(!this.isCollapsed));
        toggleCartBtn.innerHTML = `${this.isCollapsed ? 'View order' : 'Hide order'} <span aria-hidden="true">${this.isCollapsed ? '⌃' : '⌄'}</span>`;
      });
    }

    this.container.querySelectorAll('.btn-qty-plus').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx);
        if (this.draftItems[idx]) {
          this.draftItems[idx].quantity = (this.draftItems[idx].quantity || 1) + 1;
          if (this.onUpdateItems) this.onUpdateItems(this.draftItems);
          this.updateContent();
        }
      });
    });

    this.container.querySelectorAll('.btn-qty-minus').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx);
        if (this.draftItems[idx]) {
          if (this.draftItems[idx].quantity > 1) {
            this.draftItems[idx].quantity -= 1;
          } else {
            this.draftItems.splice(idx, 1);
          }
          if (this.onUpdateItems) this.onUpdateItems(this.draftItems);
          this.updateContent();
        }
      });
    });

    this.container.querySelectorAll('.btn-remove-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx);
        this.draftItems.splice(idx, 1);
        if (this.editingNoteIdx === idx) this.editingNoteIdx = null;
        if (this.onUpdateItems) this.onUpdateItems(this.draftItems);
        this.updateContent();
      });
    });

    this.container.querySelectorAll('.btn-toggle-note').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx);
        this.editingNoteIdx = this.editingNoteIdx === idx ? null : idx;
        this.updateContent();
        if (this.editingNoteIdx !== null) {
          this.container.querySelector(`.input-item-note[data-idx="${idx}"]`)?.focus();
        }
      });
    });

    this.container.querySelectorAll('.input-item-note').forEach(input => {
      input.addEventListener('input', () => {
        const idx = parseInt(input.dataset.idx);
        if (this.draftItems[idx]) {
          this.draftItems[idx].notes = input.value;
          if (this.onUpdateItems) this.onUpdateItems(this.draftItems);
        }
      });
    });

    this.container.querySelectorAll('.btn-quick-note').forEach(chip => {
      chip.addEventListener('click', () => {
        const idx = parseInt(chip.dataset.idx);
        const item = this.draftItems[idx];
        if (!item) return;
        const text = chip.dataset.chip;
        const cur = String(item.notes || '').trim();
        item.notes = !cur ? text : (cur.toLowerCase().includes(text.toLowerCase()) ? cur : `${cur}, ${text}`);
        if (this.onUpdateItems) this.onUpdateItems(this.draftItems);
        this.updateContent();
      });
    });

    this.container.querySelectorAll('.btn-done-note').forEach(btn => {
      btn.addEventListener('click', () => {
        this.editingNoteIdx = null;
        this.updateContent();
      });
    });

    const reviewBtn = this.container.querySelector('#btn-review-order');
    if (reviewBtn && this.draftItems.length) {
      reviewBtn.addEventListener('click', () => {
        if (this.onReviewOrder) this.onReviewOrder(this.draftItems);
      });
    }
  }
}
