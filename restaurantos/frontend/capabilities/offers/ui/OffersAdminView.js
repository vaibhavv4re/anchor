/**
 * Capability - Offers & Promotions Admin UI (Slice 1)
 *
 * Admin authoring surface for time-windowed pricing offers:
 *  - Visual 7-day x 24h timeline per offer (drawn from the same pure engine
 *    window semantics used by billing: [start, end), cross-midnight anchored
 *    to its start day, start === end meaning all day).
 *  - Create / edit modal for BOGO, PERCENT, FLAT and FIXED_PRICE offers with
 *    schedule, scope and caps.
 *  - Derived live state (RUNNING / SCHEDULED / OUTSIDE_WINDOW / PAUSED /
 *    ARCHIVED / EXPIRED) recomputed from the server clock via the pure engine,
 *    refreshed by the OfferWindowWatcher boundary subscription.
 */
import { offerModel } from '../../../../../businessos/platform/offers/offerModel.js';
import {
  OFFER_TYPES,
  OFFER_STACKING,
  OFFER_STATUSES,
  OFFER_DOMAINS,
  DEFAULT_TIMEZONE,
  getZonedParts,
  getNextOfferBoundary
} from '../../../../../businessos/platform/offers/offerEngine.js';
import { OfferWindowWatcher } from '../../../../../businessos/platform/offers/offerWindowWatcher.js';
import {
  buildOfferScopeOptions,
  filterScopeOptionsByDomain,
  getAvailableExcludeItems
} from '../../../../../businessos/platform/offers/offerScopeOptions.js';
import { menuMasterModel } from '../../../../../businessos/platform/ordering/menuMasterModel.js';
import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const PHASE_META = {
  RUNNING: { label: 'RUNNING', color: 'var(--status-success, #10b981)' },
  SCHEDULED: { label: 'SCHEDULED', color: 'var(--accent-primary, #3b82f6)' },
  OUTSIDE_WINDOW: { label: 'OUTSIDE WINDOW', color: 'var(--text-muted, #94a3b8)' },
  PAUSED: { label: 'PAUSED', color: 'var(--status-warning, #f59e0b)' },
  ARCHIVED: { label: 'ARCHIVED', color: 'var(--text-muted, #94a3b8)' },
  EXPIRED: { label: 'EXPIRED', color: 'var(--status-danger, #ef4444)' }
};

const TYPE_LABELS = {
  BOGO: '1+1 / BOGO',
  PERCENT: 'Percent Off',
  FLAT: 'Flat Amount Off',
  FIXED_PRICE: 'Fixed Price'
};

const INPUT_STYLE = 'padding:8px 10px; border-radius:6px; border:1px solid var(--border-subtle,#334155); background:var(--bg-surface-2,#1e293b); color:var(--text-primary,#e5e7eb); width:100%; box-sizing:border-box;';
const SECTION_STYLE = 'border:1px solid var(--border-subtle,#334155); border-radius:8px; padding:14px; display:flex; flex-direction:column; gap:10px;';
const GRID2_STYLE = 'display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px;';
const GRID3_STYLE = 'display:grid; grid-template-columns:repeat(3, minmax(0,1fr)); gap:10px;';
const PRICING_MODE_OPTIONS = [
  { value: 'AC', label: 'AC' },
  { value: 'NON_AC', label: 'Non-AC' }
];

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function fmtMoney(n) {
  return `₹${(Number(n) || 0).toFixed(2)}`;
}

function timeToMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatInZone(iso, tz) {
  if (!iso) return '--';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz || DEFAULT_TIMEZONE,
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(iso));
  } catch (_) {
    return new Date(iso).toLocaleString();
  }
}

export class OffersAdminView {
  constructor(deps = {}) {
    this.dataGateway = deps.dataGateway || null;
    this.authEngine = deps.authEngine || null;
    this.platformEventBus = deps.platformEventBus || platformEventBus;
    this.repositories = deps.repositories || null;
    this.tenantId = deps.tenantId || null;

    this.container = null;
    this._unsubscribers = [];
    this._watcher = null;
    this._modalEl = null;
  }

  _getDataGateway() {
    if (this.dataGateway) return this.dataGateway;
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform && window.__APP__.platform.dataGateway) {
      return window.__APP__.platform.dataGateway;
    }
    return null;
  }

  _loadMenuItems() {
    try {
      const items = menuMasterModel.getAllMenuItems();
      return Array.isArray(items) ? items : [];
    } catch (_) {
      return [];
    }
  }

  _resolveTenantId() {
    if (this.tenantId) return this.tenantId;
    try {
      if (this.authEngine && typeof this.authEngine.getCurrentSession === 'function') {
        const session = this.authEngine.getCurrentSession();
        if (session && session.tenantId) return (this.tenantId = session.tenantId);
      }
    } catch (_) {}
    try {
      if (typeof sessionStorage !== 'undefined') {
        const session = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        if (session.tenantId) return (this.tenantId = session.tenantId);
      }
    } catch (_) {}
    return 'tenant_h0qc7wf';
  }

  _actorName() {
    try {
      if (this.authEngine && typeof this.authEngine.getCurrentSession === 'function') {
        const session = this.authEngine.getCurrentSession();
        return (session && (session.employeeName || session.employeeId)) || null;
      }
    } catch (_) {}
    return null;
  }

  render() {
    this.container = document.createElement('div');
    this.container.className = 'offers-admin-view animate-fade-in';
    this.container.style.cssText = 'display:flex; flex-direction:column; gap:20px; padding-bottom:40px;';
    this._paint();
    this._bind();
    this._startWatcher();
    this._hydrateFromGateway();
    return this.container;
  }

  destroy() {
    this._stopWatcher();
    for (const unsubscribe of this._unsubscribers.splice(0)) {
      try { unsubscribe(); } catch (_) {}
    }
    this._closeEditor();
  }

  _hydrateFromGateway() {
    const dg = this._getDataGateway();
    if (!dg || typeof dg.getCollection !== 'function') return;
    const tenantId = this._resolveTenantId();
    Promise.resolve()
      .then(() => dg.getCollection('offers', tenantId))
      .then(() => this._paint())
      .catch(() => {});
  }

  _startWatcher() {
    this._stopWatcher();
    this._watcher = new OfferWindowWatcher({
      getOffers: () => offerModel.getAll(this._resolveTenantId()),
      eventBus: this.platformEventBus
    }).start();
  }

  _stopWatcher() {
    if (this._watcher) {
      try { this._watcher.stop(); } catch (_) {}
      this._watcher = null;
    }
  }

  _bind() {
    if (!this.container) return;
    this.container.addEventListener('click', (ev) => this._onClick(ev));

    const bus = this.platformEventBus;
    if (bus && typeof bus.subscribe === 'function') {
      this._unsubscribers.push(bus.subscribe('offers:changed', () => this._paint()));
      this._unsubscribers.push(bus.subscribe('offer:window_changed', () => this._paint()));
    }
  }

  async _onClick(ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id || null;

    if (action === 'new-offer') {
      this._openEditor(null);
    } else if (action === 'edit-offer') {
      const existing = id ? offerModel.getById(id, this._resolveTenantId()) : null;
      if (existing) this._openEditor(existing);
    } else if (action === 'toggle-pause') {
      await this._setStatus(id, OFFER_STATUSES.PAUSED);
    } else if (action === 'toggle-resume') {
      await this._setStatus(id, OFFER_STATUSES.ACTIVE);
    } else if (action === 'archive-offer') {
      const existing = id ? offerModel.getById(id, this._resolveTenantId()) : null;
      const name = existing ? existing.name : id;
      if (typeof confirm === 'function' && !confirm(`Archive offer "${name}"? Existing bills keep their snapshots.`)) return;
      await this._setStatus(id, OFFER_STATUSES.ARCHIVED);
    } else if (action === 'restore-offer') {
      await this._setStatus(id, OFFER_STATUSES.ACTIVE);
    }
  }

  async _setStatus(id, status) {
    if (!id) return;
    try {
      const { status: syncStatus } = await offerModel.setStatus(id, status, { tenantId: this._resolveTenantId() });
      this._paint();
      this._notifySync(syncStatus, `Offer set to ${status}`);
    } catch (err) {
      if (typeof alert === 'function') alert(`Could not update offer: ${err.message || err}`);
    }
  }

  _notifySync(status, message) {
    if (typeof alert !== 'function') return;
    if (status === 'synced') {
      alert(`✅ ${message} and synced.`);
    } else if (status === 'queued') {
      alert(`⚠️ ${message} on this device and queued for cloud sync. Not yet confirmed on the server.`);
    } else {
      alert(`${message} locally.`);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* List rendering                                                           */
  /* ------------------------------------------------------------------------ */

  _paint() {
    if (!this.container) return;
    const tenantId = this._resolveTenantId();
    const now = new Date();
    const rows = offerModel.getOffersWithState(tenantId, now);
    const nextBoundary = getNextOfferBoundary(rows.map((r) => r.offer), now);
    const activeCount = rows.filter((r) => r.state.active).length;
    const visibleCount = rows.filter((r) => String(r.offer.status) !== OFFER_STATUSES.ARCHIVED).length;

    const boundaryText = nextBoundary
      ? `Next change: <strong>${esc(nextBoundary.offerName || nextBoundary.offerId || 'Offer')}</strong> ${nextBoundary.kind === 'END' ? 'ends' : 'starts'} ${esc(formatInZone(nextBoundary.at, this._tzOf(rows, nextBoundary.offerId)))}`
      : 'No upcoming offer window changes.';

    const cards = rows.length
      ? rows.map(({ offer, state }) => this._renderOfferCard(offer, state, now)).join('')
      : `
        <div class="card" style="background:var(--bg-surface-1,#111827); border:1px dashed var(--border-subtle,#334155); border-radius:10px; padding:36px; text-align:center; color:var(--text-muted,#94a3b8);">
          <div style="font-size:2rem; margin-bottom:8px;">🏷️</div>
          <div style="font-size:1.05rem; font-weight:700; color:var(--text-primary,#e5e7eb); margin-bottom:6px;">No offers configured yet</div>
          <div style="font-size:0.85rem;">Create a time-windowed offer (1+1, happy hour, percent or fixed price) and it will go live automatically on its timeline.</div>
        </div>`;

    this.container.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:16px;">
        <div>
          <h2 style="font-size:1.75rem; margin:0;">🏷️ Offers &amp; Promotions</h2>
          <p style="color:var(--text-muted,#94a3b8); font-size:0.875rem; margin:4px 0 0 0;">
            Time-windowed pricing offers. State is derived live from the schedule and server clock — there is no manual "start" switch.
          </p>
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <button class="btn-secondary" data-action="new-offer" style="padding:10px 16px; font-weight:700; cursor:pointer;">＋ New Offer</button>
        </div>
      </div>

      <div style="display:flex; gap:12px; flex-wrap:wrap; align-items:center; background:var(--bg-surface-2,#1e293b); border:1px solid var(--border-subtle,#334155); border-radius:8px; padding:12px 16px; font-size:0.82rem;">
        <span class="badge badge-success" style="padding:4px 10px; font-weight:700;">Running now: ${activeCount}</span>
        <span class="badge" style="padding:4px 10px; font-weight:700; background:var(--bg-surface-1,#111827); color:var(--text-secondary,#cbd5e1);">Configured: ${visibleCount}</span>
        <span class="badge" style="padding:4px 10px; font-weight:700; background:var(--bg-surface-1,#111827); color:var(--text-muted,#94a3b8);">Archived: ${rows.length - visibleCount}</span>
        <span style="color:var(--text-muted,#94a3b8); margin-left:auto;">${boundaryText}</span>
      </div>

      <div style="display:flex; flex-direction:column; gap:16px;">
        ${cards}
      </div>
    `;
  }

  _tzOf(rows, offerId) {
    const hit = rows.find((r) => r.offer && r.offer.id === offerId);
    return (hit && hit.offer.schedule && hit.offer.schedule.timezone) || DEFAULT_TIMEZONE;
  }

  _benefitSummary(offer) {
    const b = offer.benefit || {};
    switch (offer.type) {
      case OFFER_TYPES.BOGO:
        return `Buy ${b.buyQty} get ${b.freeQty} free (${b.buyQty}+${b.freeQty} per group)`;
      case OFFER_TYPES.PERCENT:
        return `${b.percent}% off item price`;
      case OFFER_TYPES.FLAT:
        return `Flat ${fmtMoney(b.amount)} off per unit`;
      case OFFER_TYPES.FIXED_PRICE:
        return `Fixed price ${fmtMoney(b.fixedPrice)} per unit`;
      default:
        return '';
    }
  }

  _scopeSummary(offer) {
    const s = offer.scope || {};
    const parts = [];
    parts.push(`Domain: ${s.domain || 'ALL'}`);
    if (Array.isArray(s.categories) && s.categories.length) parts.push(`Categories: ${s.categories.join(', ')}`);
    if (Array.isArray(s.itemCodes) && s.itemCodes.length) parts.push(`Items: ${s.itemCodes.join(', ')}`);
    if (Array.isArray(s.excludeItemCodes) && s.excludeItemCodes.length) parts.push(`Excludes: ${s.excludeItemCodes.join(', ')}`);
    if (Array.isArray(s.pricingModes) && s.pricingModes.length) parts.push(`Pricing modes: ${s.pricingModes.join(', ')}`);
    if (Number(s.minLineQty) > 1) parts.push(`Min line qty: ${s.minLineQty}`);
    return parts.join(' · ');
  }

  _capsSummary(offer) {
    const c = offer.caps || {};
    const parts = [];
    if (c.maxDiscountAmount !== null && c.maxDiscountAmount !== undefined) parts.push(`Max discount / line: ${fmtMoney(c.maxDiscountAmount)}`);
    if (c.maxPerSession !== null && c.maxPerSession !== undefined) parts.push(`Max / session: ${fmtMoney(c.maxPerSession)}`);
    return parts.length ? parts.join(' · ') : 'No caps';
  }

  _scheduleSummary(offer) {
    const s = offer.schedule || {};
    const parts = [];
    if (s.startDate || s.endDate) {
      parts.push(`${s.startDate || 'Always'} → ${s.endDate || 'No end'}`);
    } else {
      parts.push('Date range: Always');
    }
    if (Array.isArray(s.daysOfWeek) && s.daysOfWeek.length) {
      parts.push(`Days: ${s.daysOfWeek.map((d) => DAY_LABELS[d] || d).join(', ')}`);
    } else {
      parts.push('Days: Every day');
    }
    if (Array.isArray(s.timeWindows) && s.timeWindows.length) {
      parts.push(`Windows: ${s.timeWindows.map((w) => `${w.start}–${w.end}${w.start === w.end ? ' (all day)' : (w.start > w.end ? ' (next day)' : '')}`).join(', ')}`);
    } else {
      parts.push('Windows: All day');
    }
    parts.push(`TZ: ${s.timezone || DEFAULT_TIMEZONE}`);
    return parts.join(' · ');
  }

  _stateDetail(state) {
    const tz = state.timezone || DEFAULT_TIMEZONE;
    switch (state.phase) {
      case 'RUNNING':
        return state.nextEndAt ? `Ends ${formatInZone(state.nextEndAt, tz)}` : 'Running (open-ended)';
      case 'SCHEDULED':
        return state.nextStartAt ? `Starts ${formatInZone(state.nextStartAt, tz)}` : 'Scheduled';
      case 'OUTSIDE_WINDOW':
        return state.nextStartAt ? `Next window starts ${formatInZone(state.nextStartAt, tz)}` : 'No upcoming window';
      case 'PAUSED':
        return 'Paused by admin';
      case 'ARCHIVED':
        return 'Archived';
      case 'EXPIRED':
        return 'Schedule ended';
      default:
        return '';
    }
  }

  _renderOfferCard(offer, state, now) {
    const meta = PHASE_META[state.phase] || PHASE_META.OUTSIDE_WINDOW;
    const phaseDetail = this._stateDetail(state);
    const isArchived = offer.status === OFFER_STATUSES.ARCHIVED;

    const actions = [];
    if (offer.status === OFFER_STATUSES.ACTIVE) {
      actions.push(`<button class="btn-secondary" data-action="toggle-pause" data-id="${esc(offer.id)}" title="Pause offer" style="padding:6px 10px; font-size:0.78rem; cursor:pointer;">⏸ Pause</button>`);
    } else if (offer.status === OFFER_STATUSES.PAUSED) {
      actions.push(`<button class="btn-secondary" data-action="toggle-resume" data-id="${esc(offer.id)}" title="Resume offer" style="padding:6px 10px; font-size:0.78rem; cursor:pointer;">▶ Resume</button>`);
    }
    actions.push(`<button class="btn-secondary" data-action="edit-offer" data-id="${esc(offer.id)}" style="padding:6px 10px; font-size:0.78rem; cursor:pointer;">✏️ Edit</button>`);
    if (isArchived) {
      actions.push(`<button class="btn-secondary" data-action="restore-offer" data-id="${esc(offer.id)}" style="padding:6px 10px; font-size:0.78rem; cursor:pointer;">♻ Restore</button>`);
    } else {
      actions.push(`<button class="btn-secondary" data-action="archive-offer" data-id="${esc(offer.id)}" style="padding:6px 10px; font-size:0.78rem; cursor:pointer; color:var(--status-danger,#ef4444);">🗑 Archive</button>`);
    }

    return `
      <div class="card" data-offer-id="${esc(offer.id)}" style="background:var(--bg-surface-1,#111827); border:1px solid var(--border-subtle,#334155); border-left:4px solid ${meta.color}; border-radius:10px; padding:18px; display:flex; flex-direction:column; gap:12px; opacity:${isArchived ? 0.75 : 1};">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap;">
          <div style="display:flex; flex-direction:column; gap:6px; min-width:240px;">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <strong style="font-size:1.05rem;">${esc(offer.name || 'Untitled offer')}</strong>
              ${offer.code ? `<code style="font-size:0.75rem; padding:2px 6px; border-radius:4px; background:var(--bg-surface-2,#1e293b); color:var(--text-secondary,#cbd5e1);">${esc(offer.code)}</code>` : ''}
              <span class="badge" style="padding:3px 9px; font-size:0.7rem; font-weight:700; background:${meta.color}; color:#0b1220;">${esc(meta.label)}</span>
              <span class="badge" style="padding:3px 9px; font-size:0.7rem; font-weight:700; background:var(--bg-surface-2,#1e293b); color:var(--text-secondary,#cbd5e1);">${esc(TYPE_LABELS[offer.type] || offer.type)}</span>
              <span class="badge" style="padding:3px 9px; font-size:0.7rem; font-weight:700; background:var(--bg-surface-2,#1e293b); color:var(--text-secondary,#cbd5e1);">${esc(offer.status)}</span>
              ${offer.priority ? `<span class="badge" style="padding:3px 9px; font-size:0.7rem; font-weight:700; background:var(--bg-surface-2,#1e293b); color:var(--text-secondary,#cbd5e1);">Priority ${esc(offer.priority)}</span>` : ''}
              <span class="badge" style="padding:3px 9px; font-size:0.7rem; font-weight:700; background:var(--bg-surface-2,#1e293b); color:var(--text-secondary,#cbd5e1);">${offer.stacking === OFFER_STACKING.STACKABLE ? 'STACKABLE' : 'EXCLUSIVE'}</span>
              ${offer.allowWithCashierDiscount === false ? `<span class="badge" style="padding:3px 9px; font-size:0.7rem; font-weight:700; background:var(--status-warning,#f59e0b); color:#0b1220;">NO CASHIER DISCOUNT ON TOP</span>` : ''}
            </div>
            <div style="font-size:0.82rem; color:var(--text-secondary,#cbd5e1); font-weight:600;">
              ${esc(phaseDetail)}
              ${offer.description ? `<span style="font-weight:400; color:var(--text-muted,#94a3b8);"> — ${esc(offer.description)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            ${actions.join('')}
          </div>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; font-size:0.78rem; color:var(--text-secondary,#cbd5e1);">
          <div><span style="color:var(--text-muted,#94a3b8); font-weight:700;">BENEFIT</span><div>${esc(this._benefitSummary(offer))}</div></div>
          <div><span style="color:var(--text-muted,#94a3b8); font-weight:700;">SCOPE</span><div>${esc(this._scopeSummary(offer))}</div></div>
          <div><span style="color:var(--text-muted,#94a3b8); font-weight:700;">CAPS</span><div>${esc(this._capsSummary(offer))}</div></div>
        </div>
        <div style="font-size:0.78rem; color:var(--text-muted,#94a3b8);">
          <span style="font-weight:700;">SCHEDULE</span> ${esc(this._scheduleSummary(offer))}
        </div>

        ${this._renderTimeline(offer, state, now)}
      </div>
    `;
  }

  _renderTimeline(offer, state, now) {
    const sched = offer.schedule || {};
    const tz = sched.timezone || DEFAULT_TIMEZONE;
    const days = Array.isArray(sched.daysOfWeek) ? sched.daysOfWeek.map(Number) : [];
    const allowAllDays = days.length === 0;
    const windows = Array.isArray(sched.timeWindows) && sched.timeWindows.length
      ? sched.timeWindows
      : [{ start: '00:00', end: '00:00', allDay: true }];

    let nowParts = null;
    try { nowParts = getZonedParts(now, tz); } catch (_) { nowParts = null; }

    const barColor = state.phase === 'RUNNING' ? 'var(--status-success, #10b981)' : 'var(--accent-primary, #3b82f6)';
    const rowBg = 'var(--bg-surface-2, #1e293b)';
    const borderCol = 'var(--border-subtle, #334155)';

    const ruler = `
      <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px;">
        <div style="width:34px; flex-shrink:0;"></div>
        <div style="position:relative; flex:1; height:14px; font-size:0.65rem; color:var(--text-muted, #94a3b8);">
          ${[0, 6, 12, 18, 24].map((h) => {
            const anchor = h === 0 ? '0' : (h === 24 ? '-100%' : '-50%');
            return `<span style="position:absolute; left:${(h / 24) * 100}%; transform:translateX(${anchor}); white-space:nowrap;">${pad2(h)}:00</span>`;
          }).join('')}
        </div>
      </div>`;

    const rows = DAY_LABELS.map((label, wd) => {
      const allowed = allowAllDays || days.includes(wd);
      const segments = [];

      if (allowed) {
        for (const w of windows) {
          if (w.allDay) {
            segments.push(`<div title="All day" style="position:absolute; left:0; width:100%; top:3px; bottom:3px; background:${barColor}; opacity:0.65; border-radius:4px;"></div>`);
            continue;
          }
          const s = timeToMinutes(w.start);
          const e = timeToMinutes(w.end);
          if (s === null || e === null) continue;

          if (s === e) {
            segments.push(`<div title="${esc(w.start)}–${esc(w.end)} (all day)" style="position:absolute; left:0; width:100%; top:3px; bottom:3px; background:${barColor}; opacity:0.65; border-radius:4px;"></div>`);
          } else if (s < e) {
            const left = (s / 1440) * 100;
            const width = ((e - s) / 1440) * 100;
            segments.push(`<div title="${esc(w.start)}–${esc(w.end)}" style="position:absolute; left:${left.toFixed(3)}%; width:${width.toFixed(3)}%; top:3px; bottom:3px; background:${barColor}; opacity:0.78; border-radius:4px;"></div>`);
          } else {
            // Cross-midnight window anchored to this start day.
            const leftMain = (s / 1440) * 100;
            const widthMain = ((1440 - s) / 1440) * 100;
            const widthCarry = (e / 1440) * 100;
            segments.push(`<div title="${esc(w.start)}–${esc(w.end)} (carries to next day)" style="position:absolute; left:${leftMain.toFixed(3)}%; width:${widthMain.toFixed(3)}%; top:3px; bottom:3px; background:${barColor}; opacity:0.82; border-radius:4px 0 0 4px;"></div>`);
            if (widthCarry > 0) {
              segments.push(`<div title="${esc(w.start)}–${esc(w.end)} (spillover from previous day)" style="position:absolute; left:0; width:${widthCarry.toFixed(3)}%; top:3px; bottom:3px; background:${barColor}; opacity:0.28; border:1px dashed ${barColor}; border-radius:0 4px 4px 0; box-sizing:border-box;"></div>`);
            }
          }
        }
        if (nowParts && nowParts.weekday === wd) {
          const leftNow = (nowParts.minutesOfDay / 1440) * 100;
          segments.push(`<div title="Now ${pad2(nowParts.hour)}:${pad2(nowParts.minute)}" style="position:absolute; left:${leftNow.toFixed(3)}%; top:0; bottom:0; width:2px; background:var(--status-danger, #ef4444);"></div>`);
        }
      }

      return `
        <div style="display:flex; align-items:center; gap:8px; margin-bottom:3px;">
          <div style="width:34px; flex-shrink:0; font-size:0.7rem; font-weight:700; color:${allowed ? 'var(--text-secondary, #cbd5e1)' : 'var(--text-muted, #64748b)'}; opacity:${allowed ? 1 : 0.55};">${label}</div>
          <div style="position:relative; flex:1; height:22px; background:${rowBg}; border-radius:4px; overflow:hidden; opacity:${allowed ? 1 : 0.45}; border:1px solid ${borderCol};">
            ${segments.join('')}
          </div>
        </div>`;
    }).join('');

    return `<div style="background:var(--bg-surface-0,#0b1220); border:1px solid ${borderCol}; border-radius:8px; padding:10px 12px;">${ruler}${rows}</div>`;
  }

  /* ------------------------------------------------------------------------ */
  /* Editor modal                                                             */
  /* ------------------------------------------------------------------------ */

  _field(label, inner, hint = '') {
    return `
      <label style="display:flex; flex-direction:column; gap:4px; font-size:0.78rem; font-weight:600; color:var(--text-secondary,#cbd5e1);">
        <span>${label}</span>
        ${inner}
        ${hint ? `<span style="font-weight:400; font-size:0.7rem; color:var(--text-muted,#64748b);">${hint}</span>` : ''}
      </label>`;
  }

  _input(id, type, value, extra = '') {
    return `<input id="${id}" class="offer-input" type="${type}" value="${esc(value)}" style="${INPUT_STYLE}" ${extra}>`;
  }

  _select(id, options, value) {
    return `<select id="${id}" class="offer-input" style="${INPUT_STYLE}">
      ${options.map((opt) => `<option value="${esc(opt.value)}" ${String(opt.value) === String(value) ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}
    </select>`;
  }

  _fieldBlock(label, inner, hint = '') {
    return `
      <div style="display:flex; flex-direction:column; gap:4px; font-size:0.78rem; font-weight:600; color:var(--text-secondary,#cbd5e1);">
        <span>${label}</span>
        ${inner}
        ${hint ? `<span style="font-weight:400; font-size:0.7rem; color:var(--text-muted,#64748b);">${hint}</span>` : ''}
      </div>`;
  }

  _pickerHtml(key, placeholder, searchPlaceholder) {
    return `
      <div class="offer-picker" data-picker="${key}" style="position:relative;">
        <div class="offer-picker-toggle" role="button" tabindex="0" style="min-height:40px; display:flex; flex-wrap:wrap; gap:6px; align-items:center; padding:6px 30px 6px 8px; border-radius:6px; border:1px solid var(--border-subtle,#334155); background:var(--bg-surface-2,#1e293b); color:var(--text-primary,#e5e7eb); cursor:pointer; box-sizing:border-box; position:relative;">
          <span class="offer-picker-chips" style="display:flex; flex-wrap:wrap; gap:6px; align-items:center;"></span>
          <span class="offer-picker-placeholder" style="font-weight:400; color:var(--text-muted,#64748b); font-size:0.78rem;">${esc(placeholder)}</span>
          <span style="position:absolute; right:10px; top:50%; transform:translateY(-50%); color:var(--text-muted,#94a3b8); pointer-events:none;">▾</span>
        </div>
        <div class="offer-picker-panel" style="display:none; margin-top:6px; border:1px solid var(--border-subtle,#334155); border-radius:8px; background:var(--bg-surface-1,#111827); padding:8px; flex-direction:column; gap:8px;">
          <input type="text" class="offer-picker-search" placeholder="${esc(searchPlaceholder)}" autocomplete="off" style="${INPUT_STYLE} font-weight:400;">
          <div class="offer-picker-options" style="display:flex; flex-direction:column; gap:2px; max-height:220px; overflow-y:auto;"></div>
          <div class="offer-picker-empty" style="display:none; font-size:0.75rem; color:var(--text-muted,#64748b); padding:6px 4px;">No matching options</div>
        </div>
      </div>`;
  }

  _windowRowHtml(w = { start: '', end: '' }) {
    return `
      <div class="offer-window-row" style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">
        <input type="time" class="offer-window-start offer-input" value="${esc(w.start || '')}" style="${INPUT_STYLE}">
        <span style="font-size:0.75rem; color:var(--text-muted,#94a3b8);">to</span>
        <input type="time" class="offer-window-end offer-input" value="${esc(w.end || '')}" style="${INPUT_STYLE}">
        <button type="button" class="btn-secondary offer-window-remove" title="Remove window" style="padding:6px 10px; cursor:pointer;">✕</button>
      </div>`;
  }

  _closeEditor() {
    if (this._modalEl && this._modalEl.parentNode) {
      this._modalEl.parentNode.removeChild(this._modalEl);
    }
    this._modalEl = null;
  }

  _openEditor(existing) {
    if (typeof document === 'undefined') return;
    this._closeEditor();

    const isEdit = Boolean(existing && existing.id);
    const offerType = (existing && existing.type) || OFFER_TYPES.PERCENT;
    const b = (existing && existing.benefit) || {};
    const sched = (existing && existing.schedule) || {};
    const scope = (existing && existing.scope) || {};
    const caps = (existing && existing.caps) || {};
    const days = Array.isArray(sched.daysOfWeek) ? sched.daysOfWeek.map(Number) : [];
    const windows = Array.isArray(sched.timeWindows) ? sched.timeWindows : [];

    const num = (v, fallback = '') => (v === null || v === undefined ? fallback : String(v));

    const scopeState = {
      domain: String(scope.domain || OFFER_DOMAINS.ALL).toUpperCase(),
      categories: Array.isArray(scope.categories) ? scope.categories.map((v) => String(v)) : [],
      itemCodes: Array.isArray(scope.itemCodes) ? scope.itemCodes.map((v) => String(v)) : [],
      excludeItemCodes: Array.isArray(scope.excludeItemCodes) ? scope.excludeItemCodes.map((v) => String(v)) : [],
      pricingModes: Array.isArray(scope.pricingModes) ? scope.pricingModes.map((v) => String(v).toUpperCase()) : []
    };
    const scopeCatalog = buildOfferScopeOptions(this._loadMenuItems());
    const pricingModeOptions = [...PRICING_MODE_OPTIONS];
    for (const mode of scopeState.pricingModes) {
      if (!pricingModeOptions.some((opt) => opt.value === mode)) pricingModeOptions.push({ value: mode, label: mode });
    }

    const windowsHtml = windows.length
      ? windows.map((w) => this._windowRowHtml(w)).join('')
      : '';

    const daysHtml = DAY_LABELS.map((label, wd) => `
      <label style="display:inline-flex; align-items:center; gap:4px; margin-right:12px; font-size:0.78rem; font-weight:600; color:var(--text-secondary,#cbd5e1); cursor:pointer;">
        <input type="checkbox" class="offer-day-checkbox" value="${wd}" ${days.includes(wd) ? 'checked' : ''}> ${label}
      </label>`).join('');

    const overlay = document.createElement('div');
    overlay.id = 'offers-editor-overlay';
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.65); z-index:9999; display:flex; align-items:flex-start; justify-content:center; padding:24px; overflow-y:auto;';

    overlay.innerHTML = `
      <div style="width:100%; max-width:860px; background:var(--bg-surface-1,#111827); border:1px solid var(--border-subtle,#334155); border-radius:12px; padding:22px; color:var(--text-primary,#e5e7eb); box-shadow:0 20px 60px rgba(0,0,0,0.5);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h2 style="margin:0; font-size:1.3rem;">${isEdit ? '✏️ Edit Offer' : '🏷️ New Offer'}</h2>
          <button type="button" id="offer-editor-close" class="btn-secondary" style="padding:6px 10px; cursor:pointer;">✕</button>
        </div>
        <div id="offer-editor-error" style="display:none; margin-bottom:12px; padding:10px 12px; border-radius:6px; background:rgba(239,68,68,0.15); border:1px solid var(--status-danger,#ef4444); color:var(--status-danger,#ef4444); font-size:0.82rem; font-weight:600;"></div>
        <form id="offer-editor-form" style="display:flex; flex-direction:column; gap:16px;">

          <div style="${SECTION_STYLE}">
            <div style="font-size:0.72rem; font-weight:800; letter-spacing:1px; color:var(--text-muted,#94a3b8);">GENERAL</div>
            <div style="${GRID2_STYLE}">
              ${this._field('Offer name *', this._input('offer-name', 'text', (existing && existing.name) || '', 'placeholder="e.g. Happy Hour — 1+1 on Cocktails"'))}
              ${this._field('Internal code', this._input('offer-code', 'text', (existing && existing.code) || '', 'placeholder="e.g. HH-1P1"'), 'Optional. Must be unique among non-archived offers.')}
            </div>
            ${this._field('Description', this._input('offer-description', 'text', (existing && existing.description) || '', 'placeholder="Shown to guests on the menu badge"'))}
            <div style="${GRID3_STYLE}">
              ${this._field('Type', this._select('offer-type', [
                { value: OFFER_TYPES.BOGO, label: '1+1 / BOGO' },
                { value: OFFER_TYPES.PERCENT, label: 'Percent Off' },
                { value: OFFER_TYPES.FLAT, label: 'Flat Amount Off' },
                { value: OFFER_TYPES.FIXED_PRICE, label: 'Fixed Price' }
              ], offerType))}
              ${this._field('Status', this._select('offer-status', [
                { value: OFFER_STATUSES.ACTIVE, label: 'ACTIVE' },
                { value: OFFER_STATUSES.PAUSED, label: 'PAUSED' },
                { value: OFFER_STATUSES.ARCHIVED, label: 'ARCHIVED' }
              ], (existing && existing.status) || OFFER_STATUSES.ACTIVE))}
              ${this._field('Priority', this._input('offer-priority', 'number', num(existing && existing.priority, '0'), 'step="1"'), 'Higher wins ties when choosing the best exclusive offer.')}
            </div>
            <div style="${GRID2_STYLE}">
              ${this._field('Stacking', this._select('offer-stacking', [
                { value: OFFER_STACKING.EXCLUSIVE, label: 'EXCLUSIVE (best-for-guest wins)' },
                { value: OFFER_STACKING.STACKABLE, label: 'STACKABLE (combines on the same line)' }
              ], (existing && existing.stacking) || OFFER_STACKING.EXCLUSIVE))}
              <label style="display:flex; align-items:center; gap:8px; margin-top:22px; font-size:0.8rem; font-weight:600; color:var(--text-secondary,#cbd5e1); cursor:pointer;">
                <input type="checkbox" id="offer-allow-cashier" ${!existing || existing.allowWithCashierDiscount !== false ? 'checked' : ''}>
                Allow cashier discount on top of this offer
              </label>
            </div>
          </div>

          <div style="${SECTION_STYLE}">
            <div style="font-size:0.72rem; font-weight:800; letter-spacing:1px; color:var(--text-muted,#94a3b8);">BENEFIT</div>
            <div data-benefit="BOGO" style="display:${offerType === OFFER_TYPES.BOGO ? 'grid' : 'none'}; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px;">
              ${this._field('Buy quantity', this._input('offer-buy-qty', 'number', num(b.buyQty, '1'), 'min="1" step="1"'))}
              ${this._field('Free quantity', this._input('offer-free-qty', 'number', num(b.freeQty, '1'), 'min="1" step="1"'))}
            </div>
            <div data-benefit="PERCENT" style="display:${offerType === OFFER_TYPES.PERCENT ? 'grid' : 'none'}; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px;">
              ${this._field('Percent off (0–100)', this._input('offer-percent', 'number', num(b.percent, '10'), 'min="0.01" max="100" step="0.01"'))}
            </div>
            <div data-benefit="FLAT" style="display:${offerType === OFFER_TYPES.FLAT ? 'grid' : 'none'}; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px;">
              ${this._field('Flat amount off per unit (₹)', this._input('offer-amount', 'number', num(b.amount, '50'), 'min="0.01" step="0.01"'))}
            </div>
            <div data-benefit="FIXED_PRICE" style="display:${offerType === OFFER_TYPES.FIXED_PRICE ? 'grid' : 'none'}; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px;">
              ${this._field('Fixed price per unit (₹)', this._input('offer-fixed-price', 'number', num(b.fixedPrice, '99'), 'min="0" step="0.01"'))}
            </div>
            <div style="font-size:0.72rem; color:var(--text-muted,#64748b);">
              BOGO applies to the physical line quantity (buy 1 + get 1 free = line qty 2), so KOT/BOT and inventory deduction follow the real quantity served.
            </div>
          </div>

          <div style="${SECTION_STYLE}">
            <div style="font-size:0.72rem; font-weight:800; letter-spacing:1px; color:var(--text-muted,#94a3b8);">TIMELINE (evaluated in the offer timezone)</div>
            <div style="${GRID3_STYLE}">
              ${this._field('Start date', this._input('offer-start-date', 'date', sched.startDate || ''), 'Leave empty to start immediately.')}
              ${this._field('End date', this._input('offer-end-date', 'date', sched.endDate || ''), 'Leave empty for no end date.')}
              ${this._field('Timezone', this._input('offer-timezone', 'text', sched.timezone || DEFAULT_TIMEZONE), 'IANA timezone, e.g. Asia/Kolkata.')}
            </div>
            <div>
              <div style="font-size:0.78rem; font-weight:600; color:var(--text-secondary,#cbd5e1); margin-bottom:4px;">Days of week <span style="font-weight:400; font-size:0.7rem; color:var(--text-muted,#64748b);">(none checked = every day)</span></div>
              <div style="display:flex; flex-wrap:wrap;">${daysHtml}</div>
            </div>
            <div>
              <div style="font-size:0.78rem; font-weight:600; color:var(--text-secondary,#cbd5e1); margin-bottom:4px;">Time windows <span style="font-weight:400; font-size:0.7rem; color:var(--text-muted,#64748b);">(none = all day)</span></div>
              <div id="offer-time-windows">${windowsHtml}</div>
              <button type="button" id="offer-add-window" class="btn-secondary" style="padding:6px 12px; font-size:0.78rem; cursor:pointer;">＋ Add time window</button>
              <div style="font-size:0.72rem; color:var(--text-muted,#64748b); margin-top:6px;">
                Windows are start-inclusive and end-exclusive: 18:00→23:00 runs 18:00 up to (not including) 23:00.
                A window whose end is earlier than its start crosses midnight and belongs to its START day (22:00→02:00 on Friday runs Friday 22:00 to Saturday 02:00).
                Set start equal to end for an all-day window.
              </div>
            </div>
          </div>

          <div style="${SECTION_STYLE}">
            <div style="font-size:0.72rem; font-weight:800; letter-spacing:1px; color:var(--text-muted,#94a3b8);">SCOPE</div>
            <div style="${GRID2_STYLE}">
              ${this._field('Domain', this._select('offer-domain', [
                { value: OFFER_DOMAINS.ALL, label: 'ALL' },
                { value: OFFER_DOMAINS.FOOD, label: 'FOOD' },
                { value: OFFER_DOMAINS.BAR, label: 'BAR' }
              ], scopeState.domain))}
              ${this._field('Min line qty', this._input('offer-min-line-qty', 'number', num(scope.minLineQty, '1'), 'min="1" step="1"'))}
            </div>
            <div>
              <div style="font-size:0.78rem; font-weight:600; color:var(--text-secondary,#cbd5e1); margin-bottom:4px;">Pricing modes</div>
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                ${pricingModeOptions.map((opt) => `<button type="button" class="offer-mode-toggle" data-value="${esc(opt.value)}" aria-pressed="false" style="padding:7px 14px; border-radius:999px; border:1px solid var(--border-subtle,#334155); background:var(--bg-surface-2,#1e293b); color:var(--text-secondary,#cbd5e1); font-size:0.78rem; font-weight:700; cursor:pointer;">${esc(opt.label)}</button>`).join('')}
              </div>
              <div style="font-size:0.7rem; color:var(--text-muted,#64748b); margin-top:4px;">None selected = applies to every pricing mode.</div>
            </div>
            <div style="${GRID2_STYLE}">
              ${this._fieldBlock('Categories', this._pickerHtml('categories', 'Select categories…', 'Search categories…'), 'Pick menu sections to include. Empty = every category in the domain.')}
              ${this._fieldBlock('Item codes', this._pickerHtml('itemCodes', 'Select menu items…', 'Search by dish name or code…'), 'Pick specific menu items. Empty = all items in scope.')}
            </div>
            ${this._fieldBlock('Exclude item codes', this._pickerHtml('excludeItemCodes', 'Exclude menu items…', 'Search by dish name or code…'), 'Items here are never discounted by this offer. Only items currently in scope are listed.')}
          </div>

          <div style="${SECTION_STYLE}">
            <div style="font-size:0.72rem; font-weight:800; letter-spacing:1px; color:var(--text-muted,#94a3b8);">CAPS</div>
            <div style="${GRID2_STYLE}">
              ${this._field('Max discount per line (₹)', this._input('offer-max-discount', 'number', num(caps.maxDiscountAmount, ''), 'min="0.01" step="0.01" placeholder="No cap"'))}
              ${this._field('Max discount per session (₹)', this._input('offer-max-session', 'number', num(caps.maxPerSession, ''), 'min="0.01" step="0.01" placeholder="No cap"'))}
            </div>
          </div>

          <div style="display:flex; justify-content:flex-end; gap:10px; padding-top:8px; border-top:1px solid var(--border-subtle,#334155);">
            <button type="button" id="offer-editor-cancel" class="btn-secondary" style="padding:9px 16px; cursor:pointer;">Cancel</button>
            <button type="submit" class="btn-primary" style="padding:9px 18px; font-weight:700; cursor:pointer;">💾 Save Offer</button>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(overlay);
    this._modalEl = overlay;
    overlay._offerCtx = { options: scopeCatalog, state: scopeState };

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) {
        this._closeEditor();
        return;
      }
      const target = ev.target;
      if (!target) return;
      if (!target.closest || !target.closest('.offer-picker')) {
        this._closeAllScopePickers(overlay);
      }
      if (target.id === 'offer-editor-close') {
        this._closeEditor();
        return;
      } else if (target.id === 'offer-editor-cancel') {
        this._closeEditor();
        return;
      } else if (target.id === 'offer-add-window') {
        const host = overlay.querySelector('#offer-time-windows');
        if (host) host.insertAdjacentHTML('beforeend', this._windowRowHtml());
        return;
      } else if (target.closest && target.closest('.offer-window-remove')) {
        const row = target.closest('.offer-window-row');
        if (row) row.remove();
        return;
      }
      const chipRemove = target.closest && target.closest('.offer-picker-chip-remove');
      if (chipRemove) {
        ev.preventDefault();
        ev.stopPropagation();
        const picker = chipRemove.closest('.offer-picker');
        if (picker) this._setScopeSelection(overlay, picker.dataset.picker, chipRemove.dataset.value, false);
        return;
      }
      const modeBtn = target.closest && target.closest('.offer-mode-toggle');
      if (modeBtn) {
        this._togglePricingMode(overlay, modeBtn.dataset.value);
        return;
      }
      const pickerToggle = target.closest && target.closest('.offer-picker-toggle');
      if (pickerToggle) {
        const picker = pickerToggle.closest('.offer-picker');
        if (picker) this._togglePickerPanel(overlay, picker);
      }
    });

    overlay.addEventListener('change', (ev) => {
      const target = ev.target;
      if (!target) return;
      if (target.id === 'offer-domain') {
        if (overlay._offerCtx) overlay._offerCtx.state.domain = String(target.value || OFFER_DOMAINS.ALL).toUpperCase();
        this._refreshScopePicker(overlay, 'categories');
        this._refreshScopePicker(overlay, 'itemCodes');
        this._refreshScopePicker(overlay, 'excludeItemCodes');
        return;
      }
      if (target.classList && target.classList.contains('offer-picker-option-checkbox')) {
        const picker = target.closest('.offer-picker');
        if (picker) this._setScopeSelection(overlay, picker.dataset.picker, target.value, target.checked);
      }
    });

    overlay.addEventListener('input', (ev) => {
      const target = ev.target;
      if (target && target.classList && target.classList.contains('offer-picker-search')) {
        const picker = target.closest('.offer-picker');
        if (picker) this._renderScopePickerOptions(overlay, picker.dataset.picker);
      }
    });

    overlay.addEventListener('keydown', (ev) => {
      const target = ev.target;
      if ((ev.key === 'Enter' || ev.key === ' ') && target && target.classList && target.classList.contains('offer-picker-toggle')) {
        ev.preventDefault();
        const picker = target.closest('.offer-picker');
        if (picker) this._togglePickerPanel(overlay, picker);
      }
    });

    const typeSelect = overlay.querySelector('#offer-type');
    if (typeSelect) {
      typeSelect.addEventListener('change', () => this._syncBenefitVisibility(overlay));
    }

    const form = overlay.querySelector('#offer-editor-form');
    if (form) {
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        await this._saveFromEditor(overlay, isEdit ? existing.id : null);
      });
    }

    this._syncBenefitVisibility(overlay);
    this._refreshPricingModes(overlay);
    this._refreshScopePicker(overlay, 'categories');
    this._refreshScopePicker(overlay, 'itemCodes');
    this._refreshScopePicker(overlay, 'excludeItemCodes');
  }

  _syncBenefitVisibility(overlay) {
    if (!overlay) return;
    const typeSelect = overlay.querySelector('#offer-type');
    const selected = typeSelect ? typeSelect.value : '';
    overlay.querySelectorAll('[data-benefit]').forEach((el) => {
      el.style.display = el.dataset.benefit === selected ? 'grid' : 'none';
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Scope pickers (menu-backed multi-selects)                                */
  /* ------------------------------------------------------------------------ */

  _closeAllScopePickers(overlay, exceptKey = null) {
    overlay.querySelectorAll('.offer-picker').forEach((pickerEl) => {
      if (exceptKey && pickerEl.dataset.picker === exceptKey) return;
      const panel = pickerEl.querySelector('.offer-picker-panel');
      if (panel) panel.style.display = 'none';
    });
  }

  _togglePickerPanel(overlay, pickerEl) {
    const panel = pickerEl.querySelector('.offer-picker-panel');
    if (!panel) return;
    const wasOpen = panel.style.display === 'flex';
    this._closeAllScopePickers(overlay);
    panel.style.display = wasOpen ? 'none' : 'flex';
    if (!wasOpen) {
      const search = pickerEl.querySelector('.offer-picker-search');
      if (search) { try { search.focus(); } catch (_) {} }
    }
  }

  _scopeOptionChipLabel(options, key, value) {
    if (key === 'categories') {
      const hit = (options.categories || []).find((c) => String(c.value).toUpperCase() === String(value).toUpperCase());
      return hit ? hit.label : String(value);
    }
    const item = (options.items || []).find((i) => i.code.toUpperCase() === String(value).toUpperCase());
    return item ? `${item.name} (${item.code})` : `${value} (not in menu)`;
  }

  _refreshScopePicker(overlay, key) {
    const ctx = overlay && overlay._offerCtx;
    if (!ctx || !key) return;
    const pickerEl = overlay.querySelector(`.offer-picker[data-picker="${key}"]`);
    if (!pickerEl) return;
    const selected = Array.isArray(ctx.state[key]) ? ctx.state[key] : [];

    const chips = pickerEl.querySelector('.offer-picker-chips');
    if (chips) {
      chips.innerHTML = selected.map((value) => {
        const label = this._scopeOptionChipLabel(ctx.options, key, value);
        return `<span class="offer-picker-chip" title="${esc(label)}" style="display:inline-flex; align-items:center; gap:4px; padding:2px 6px 2px 8px; border-radius:999px; background:var(--accent-primary,#3b82f6); color:#fff; font-size:0.74rem; font-weight:600; max-width:100%;">
          <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:220px;">${esc(label)}</span>
          <button type="button" class="offer-picker-chip-remove" data-value="${esc(value)}" title="Remove" style="background:transparent; border:none; color:#fff; cursor:pointer; font-weight:800; padding:0 2px; line-height:1;">×</button>
        </span>`;
      }).join('');
    }
    const placeholder = pickerEl.querySelector('.offer-picker-placeholder');
    if (placeholder) placeholder.style.display = selected.length ? 'none' : 'inline';

    this._renderScopePickerOptions(overlay, key);
  }

  _renderScopePickerOptions(overlay, key) {
    const ctx = overlay && overlay._offerCtx;
    if (!ctx || !key) return;
    const pickerEl = overlay.querySelector(`.offer-picker[data-picker="${key}"]`);
    if (!pickerEl) return;
    const state = ctx.state;

    let optionList;
    if (key === 'categories') {
      const scoped = filterScopeOptionsByDomain(ctx.options, state.domain);
      optionList = scoped.categories.map((c) => ({
        value: c.value,
        label: c.label,
        meta: `${c.count} item${c.count === 1 ? '' : 's'}`,
        search: `${c.label} ${c.value}`.toLowerCase()
      }));
    } else {
      const source = key === 'excludeItemCodes'
        ? getAvailableExcludeItems(ctx.options, state)
        : filterScopeOptionsByDomain(ctx.options, state.domain).items;
      optionList = source.map((item) => ({
        value: item.code,
        label: item.name,
        meta: `${item.code} · ${item.category}`,
        search: `${item.name} ${item.code} ${item.category}`.toLowerCase()
      }));
    }

    const selectedUpper = new Set((Array.isArray(state[key]) ? state[key] : []).map((v) => String(v).toUpperCase()));
    const searchEl = pickerEl.querySelector('.offer-picker-search');
    const term = String(searchEl ? searchEl.value : '').trim().toLowerCase();
    const filtered = term ? optionList.filter((opt) => opt.search.includes(term)) : optionList;

    const host = pickerEl.querySelector('.offer-picker-options');
    if (host) {
      host.innerHTML = filtered.map((opt) => `
        <label class="offer-picker-option" style="display:flex; align-items:center; gap:8px; padding:6px; border-radius:6px; cursor:pointer; font-weight:500;">
          <input type="checkbox" class="offer-picker-option-checkbox" value="${esc(opt.value)}" ${selectedUpper.has(String(opt.value).toUpperCase()) ? 'checked' : ''} style="width:16px; height:16px; cursor:pointer; flex-shrink:0;">
          <span style="display:flex; flex-direction:column; gap:1px; min-width:0; flex:1;">
            <span style="font-size:0.8rem; font-weight:600; color:var(--text-primary,#e5e7eb); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(opt.label)}</span>
            ${opt.meta ? `<span style="font-size:0.68rem; color:var(--text-muted,#94a3b8); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(opt.meta)}</span>` : ''}
          </span>
        </label>`).join('');
    }
    const emptyEl = pickerEl.querySelector('.offer-picker-empty');
    if (emptyEl) emptyEl.style.display = filtered.length ? 'none' : 'block';
  }

  _setScopeSelection(overlay, key, value, selected) {
    const ctx = overlay && overlay._offerCtx;
    if (!ctx || !key || value === undefined || value === null) return;
    const arr = Array.isArray(ctx.state[key]) ? [...ctx.state[key]] : [];
    const wanted = String(value).toUpperCase();
    const idx = arr.findIndex((v) => String(v).toUpperCase() === wanted);
    if (selected && idx === -1) arr.push(String(value));
    if (!selected && idx !== -1) arr.splice(idx, 1);
    ctx.state[key] = arr;

    this._refreshScopePicker(overlay, key);
    if (key === 'categories' || key === 'itemCodes') {
      this._refreshScopePicker(overlay, 'excludeItemCodes');
    }
  }

  _togglePricingMode(overlay, value) {
    const ctx = overlay && overlay._offerCtx;
    if (!ctx) return;
    const mode = String(value || '').toUpperCase();
    if (!mode) return;
    const list = Array.isArray(ctx.state.pricingModes) ? [...ctx.state.pricingModes] : [];
    const idx = list.findIndex((m) => String(m).toUpperCase() === mode);
    if (idx >= 0) list.splice(idx, 1); else list.push(mode);
    ctx.state.pricingModes = list;
    this._refreshPricingModes(overlay);
  }

  _refreshPricingModes(overlay) {
    const ctx = overlay && overlay._offerCtx;
    if (!ctx) return;
    const active = new Set((Array.isArray(ctx.state.pricingModes) ? ctx.state.pricingModes : []).map((m) => String(m).toUpperCase()));
    overlay.querySelectorAll('.offer-mode-toggle').forEach((btn) => {
      const on = active.has(String(btn.dataset.value || '').toUpperCase());
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.style.background = on ? 'var(--accent-primary,#3b82f6)' : 'var(--bg-surface-2,#1e293b)';
      btn.style.color = on ? '#fff' : 'var(--text-secondary,#cbd5e1)';
      btn.style.borderColor = on ? 'var(--accent-primary,#3b82f6)' : 'var(--border-subtle,#334155)';
    });
  }

  async _saveFromEditor(overlay, existingId) {
    const val = (sel) => {
      const el = overlay.querySelector(sel);
      return el ? String(el.value || '').trim() : '';
    };
    const numOrNull = (raw) => (raw === '' ? null : Number(raw));

    const type = val('#offer-type');
    const benefit = {
      buyQty: type === OFFER_TYPES.BOGO ? parseInt(val('#offer-buy-qty'), 10) : undefined,
      freeQty: type === OFFER_TYPES.BOGO ? parseInt(val('#offer-free-qty'), 10) : undefined,
      percent: type === OFFER_TYPES.PERCENT ? Number(val('#offer-percent')) : undefined,
      amount: type === OFFER_TYPES.FLAT ? Number(val('#offer-amount')) : undefined,
      fixedPrice: type === OFFER_TYPES.FIXED_PRICE ? Number(val('#offer-fixed-price')) : undefined
    };

    const daysOfWeek = [...overlay.querySelectorAll('.offer-day-checkbox:checked')].map((el) => Number(el.value));
    const timeWindows = [...overlay.querySelectorAll('.offer-window-row')]
      .map((row) => ({
        start: String((row.querySelector('.offer-window-start') || {}).value || '').trim(),
        end: String((row.querySelector('.offer-window-end') || {}).value || '').trim()
      }))
      .filter((w) => w.start || w.end);

    const allowCashierEl = overlay.querySelector('#offer-allow-cashier');
    const scopeState = overlay._offerCtx ? overlay._offerCtx.state : null;

    const payload = {
      id: existingId || undefined,
      name: val('#offer-name'),
      code: val('#offer-code'),
      description: val('#offer-description'),
      type,
      status: val('#offer-status'),
      priority: parseInt(val('#offer-priority'), 10) || 0,
      stacking: val('#offer-stacking'),
      allowWithCashierDiscount: allowCashierEl ? allowCashierEl.checked : true,
      benefit,
      schedule: {
        startDate: val('#offer-start-date') || null,
        endDate: val('#offer-end-date') || null,
        daysOfWeek,
        timeWindows,
        timezone: val('#offer-timezone') || DEFAULT_TIMEZONE
      },
      scope: {
        domain: val('#offer-domain') || OFFER_DOMAINS.ALL,
        categories: scopeState ? [...scopeState.categories] : [],
        itemCodes: scopeState ? [...scopeState.itemCodes] : [],
        excludeItemCodes: scopeState ? [...scopeState.excludeItemCodes] : [],
        pricingModes: scopeState ? scopeState.pricingModes.map((m) => String(m).toUpperCase()) : [],
        minLineQty: parseInt(val('#offer-min-line-qty'), 10) || 1
      },
      caps: {
        maxDiscountAmount: numOrNull(val('#offer-max-discount')),
        maxPerSession: numOrNull(val('#offer-max-session'))
      }
    };

    const errorBox = overlay.querySelector('#offer-editor-error');
    try {
      const { status } = await offerModel.saveOffer(payload, {
        tenantId: this._resolveTenantId(),
        actor: this._actorName()
      });
      this._closeEditor();
      this._paint();
      this._notifySync(status, existingId ? 'Offer updated' : 'Offer created');
    } catch (err) {
      if (errorBox) {
        errorBox.style.display = 'block';
        errorBox.textContent = `Could not save offer: ${err.message || err}`;
      }
    }
  }
}
