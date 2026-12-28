/**
 * BusinessOS Platform - Connectivity UI Component & Drawer (Contract v1.0)
 *
 * Renders the persistent platform-wide connectivity banner, header status badge,
 * and detailed Connection Status inspection modal across all RestaurantOS workspaces.
 */

import { connectivityManager, NetworkStates, SyncStates, DataSources } from './connectivityManager.js';

export class ConnectivityComponent {
  constructor(options = {}) {
    this.connectivityManager = options.connectivityManager || connectivityManager;
    this.bannerEl = null;
    this.badgeEl = null;
    this.modalEl = null;
    this.isBannerDismissed = false;
    this.unsubscribe = null;

    // Anti-flicker rendering state. The banner/badge are only mutated when the
    // visual state actually changes, and a transient SYNCING blip (a routine
    // background read) is deferred so it never flashes the banner (which used to
    // reflow the entire app on every poll). See updateUI()/_render().
    this._lastBadgeHtml = null;
    this._lastBannerKind = null;
    this._syncingRevealTimer = null;
    this._deferredPaint = null;
    this.SYNCING_REVEAL_MS = 600;
  }

  mount(headerMount, bannerMount) {
    if (!headerMount && !bannerMount) return;

    this.unsubscribe = this.connectivityManager.subscribe((diag) => {
      this.updateUI(diag, headerMount, bannerMount);
    });
  }

  destroy() {
    if (typeof this.unsubscribe === 'function') {
      this.unsubscribe();
    }
    if (this._syncingRevealTimer) {
      clearTimeout(this._syncingRevealTimer);
      this._syncingRevealTimer = null;
    }
    this._deferredPaint = null;
    if (this.modalEl && this.modalEl.parentNode) {
      this.modalEl.parentNode.removeChild(this.modalEl);
    }
  }

  updateUI(diag, headerMount, bannerMount) {
    // A brief SYNCING blip (routine background read/refresh) must NOT touch the
    // DOM. Mounting/unmounting the block banner above the app reflows every
    // workspace (the app-wide flicker). Only if SYNCING genuinely persists past
    // SYNCING_REVEAL_MS do we treat it as a real reconnect and paint it; a
    // settling IDLE/OFFLINE notification before then cancels the pending reveal.
    const isTransientSyncing = diag.networkState !== NetworkStates.OFFLINE
      && diag.syncState === SyncStates.SYNCING;

    if (isTransientSyncing) {
      this._deferredPaint = { diag, headerMount, bannerMount };
      if (!this._syncingRevealTimer) {
        this._syncingRevealTimer = setTimeout(() => {
          this._syncingRevealTimer = null;
          const pending = this._deferredPaint;
          this._deferredPaint = null;
          if (pending) this._render(pending.diag, pending.headerMount, pending.bannerMount);
        }, this.SYNCING_REVEAL_MS);
      }
      return;
    }

    // Non-syncing state (IDLE / OFFLINE / SYNC_ATTENTION): cancel any pending
    // reveal and paint immediately (idempotent - see _render).
    if (this._syncingRevealTimer) {
      clearTimeout(this._syncingRevealTimer);
      this._syncingRevealTimer = null;
    }
    this._deferredPaint = null;
    this._render(diag, headerMount, bannerMount);
  }

  // Visual class of the banner region. DOM is touched only when this changes,
  // so repeated identical notifications are a true no-op (no reflow, no blink).
  _bannerKind(diag) {
    if (diag.networkState === NetworkStates.OFFLINE || ['DISCONNECTED', 'AUTH_ERROR'].includes(diag.supabaseApiState)) return 'supabase-offline';
    if (diag.supabaseApiState !== 'CONNECTED') return 'supabase-checking';
    if (diag.realtimeState !== 'CONNECTED') return 'realtime-degraded';
    if (diag.syncState === SyncStates.SYNC_ATTENTION) return 'attention';
    return 'none';
  }

  _render(diag, headerMount, bannerMount) {
    if (headerMount) {
      const badgeHtml = this.renderBadgeHTML(diag);
      if (badgeHtml !== this._lastBadgeHtml) {
        headerMount.innerHTML = badgeHtml;
        this._lastBadgeHtml = badgeHtml;
        headerMount.querySelector('.connectivity-badge-btn')?.addEventListener('click', () => this.openStatusModal());
      }
    }
    if (!bannerMount) return;
    const kind = this._bannerKind(diag);
    if (kind === this._lastBannerKind) return;
    this._lastBannerKind = kind;
    if (kind === 'none') {
      bannerMount.style.display = 'none';
      bannerMount.innerHTML = '';
      return;
    }
    const config = {
      'supabase-offline': {
        background: '#7f1d1d', color: '#fee2e2', icon: '🔴',
        title: diag.supabaseApiState === 'AUTH_ERROR' ? 'Supabase authentication failed' : 'Supabase disconnected · Business actions blocked',
        detail: diag.supabaseApiState === 'AUTH_ERROR'
          ? 'This device session was rejected. Re-authenticate before taking orders, changing ticket status or settling bills.'
          : 'This device cannot reach Supabase. Actions are not saved locally and will not sync later.'
      },
      'supabase-checking': {
        background: '#78350f', color: '#fef3c7', icon: '🟡',
        title: 'Checking Supabase connection…',
        detail: 'Wait for a confirmed Supabase connection before treating any business action as saved.'
      },
      'realtime-degraded': {
        background: '#78350f', color: '#fef3c7', icon: '🟡',
        title: 'Supabase API connected · Live updates degraded',
        detail: 'Server writes can still be acknowledged. Automatic refresh is active while live multi-device notifications recover.'
      },
      attention: {
        background: '#991b1b', color: '#fee2e2', icon: '🔴',
        title: 'Supabase operation needs attention',
        detail: diag.lastOperationError || 'The latest server operation failed. Check the action result before retrying.'
      }
    }[kind];
    bannerMount.style.display = 'block';
    bannerMount.innerHTML = `
      <div class="connectivity-banner" style="background:${config.background};color:${config.color};padding:9px 18px;border-bottom:1px solid rgba(255,255,255,.18);font-family:sans-serif;">
        <div style="max-width:1400px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:10px;">
            <span style="font-size:1.15rem;">${config.icon}</span>
            <div><strong style="font-size:.9rem;color:#fff;">${config.title}</strong><div style="font-size:.8rem;margin-top:2px;">${config.detail}</div></div>
          </div>
          <button class="btn-inspect-connectivity" style="background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.3);color:#fff;padding:5px 11px;border-radius:6px;cursor:pointer;font-size:.8rem;font-weight:600;">Connection details</button>
        </div>
      </div>`;
    bannerMount.querySelector('.btn-inspect-connectivity')?.addEventListener('click', () => this.openStatusModal());
  }

  renderBadgeHTML(diag) {
    let style = 'background:rgba(16,185,129,.15);color:#10b981;border:1px solid rgba(16,185,129,.3);';
    let label = '🟢 Supabase Connected · Live';
    if (diag.networkState === NetworkStates.OFFLINE || diag.supabaseApiState === 'DISCONNECTED') {
      style = 'background:rgba(239,68,68,.2);color:#f87171;border:1px solid rgba(239,68,68,.4);';
      label = '🔴 Supabase Disconnected · Writes blocked';
    } else if (diag.supabaseApiState === 'AUTH_ERROR') {
      style = 'background:rgba(239,68,68,.2);color:#f87171;border:1px solid rgba(239,68,68,.4);';
      label = '🔴 Supabase Auth Error';
    } else if (diag.supabaseApiState !== 'CONNECTED') {
      style = 'background:rgba(245,158,11,.2);color:#fbbf24;border:1px solid rgba(245,158,11,.4);';
      label = '🟡 Checking Supabase…';
    } else if (diag.realtimeState !== 'CONNECTED') {
      style = 'background:rgba(245,158,11,.2);color:#fbbf24;border:1px solid rgba(245,158,11,.4);';
      label = '🟡 Supabase API Connected · Live Updates Degraded';
    }
    return `
      <button class="connectivity-badge-btn" style="${style}padding:6px 12px;border-radius:20px;font-weight:600;font-size:.8rem;cursor:pointer;display:flex;align-items:center;gap:6px;transition:all .2s;" title="Click to view live Supabase connection status">
        ${label}
      </button>
    `;
  }

  openStatusModal() {
    const diag = this.connectivityManager.getDiagnostics();
    if (this.modalEl?.parentNode) this.modalEl.parentNode.removeChild(this.modalEl);
    const time = value => value ? new Date(value).toLocaleString() : 'No successful request recorded yet';
    const api = diag.supabaseApiState || 'UNKNOWN';
    const realtime = diag.realtimeState || 'UNKNOWN';
    const apiColor = api === 'CONNECTED' ? '#34d399' : (api === 'AUTH_ERROR' || api === 'DISCONNECTED' ? '#f87171' : '#fbbf24');
    const rtColor = realtime === 'CONNECTED' ? '#34d399' : '#fbbf24';
    this.modalEl = document.createElement('div');
    this.modalEl.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.75);backdrop-filter:blur(4px);z-index:99999;display:flex;align-items:center;justify-content:center;padding:18px;';
    this.modalEl.innerHTML = `
      <div style="background:#1e293b;color:#f8fafc;border:1px solid #334155;border-radius:12px;width:100%;max-width:540px;padding:22px;font-family:sans-serif;box-shadow:0 20px 25px -5px rgba(0,0,0,.5);">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #334155;padding-bottom:12px;margin-bottom:16px;">
          <div><h3 style="margin:0;font-size:1.1rem;">Supabase connection</h3><div style="font-size:.78rem;color:#94a3b8;margin-top:3px;">Live server health for this device</div></div>
          <button class="btn-close-modal" style="background:none;border:0;color:#94a3b8;font-size:1.35rem;cursor:pointer;">✕</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
          <div style="background:#0f172a;padding:13px;border-radius:8px;"><div style="font-size:.75rem;color:#94a3b8;">Supabase API</div><strong class="api-status" style="color:${apiColor};font-size:.95rem;">${api}</strong></div>
          <div style="background:#0f172a;padding:13px;border-radius:8px;"><div style="font-size:.75rem;color:#94a3b8;">Realtime channel</div><strong class="realtime-status" style="color:${rtColor};font-size:.95rem;">${realtime}</strong></div>
          <div style="background:#0f172a;padding:13px;border-radius:8px;"><div style="font-size:.75rem;color:#94a3b8;">Business data source</div><strong style="font-size:.9rem;">Supabase only</strong></div>
          <div style="background:#0f172a;padding:13px;border-radius:8px;"><div style="font-size:.75rem;color:#94a3b8;">Offline write queue</div><strong style="font-size:.9rem;color:#34d399;">Disabled · 0 pending</strong></div>
        </div>
        <div style="background:#0f172a;padding:12px;border-radius:8px;margin-bottom:10px;"><div style="font-size:.75rem;color:#94a3b8;">Last successful Supabase request</div><div class="last-request" style="font-size:.85rem;margin-top:4px;">${time(diag.lastSuccessfulRequestAt)}</div></div>
        <div style="background:#0f172a;padding:12px;border-radius:8px;margin-bottom:16px;"><div style="font-size:.75rem;color:#94a3b8;">Last failed operation</div><div class="last-error" style="font-size:.85rem;margin-top:4px;color:${diag.lastOperationError ? '#fca5a5' : '#34d399'};">${diag.lastOperationError || 'None recorded'}</div></div>
        <div style="font-size:.82rem;color:#cbd5e1;line-height:1.45;margin-bottom:16px;">When Supabase is disconnected, business writes fail visibly. They are not queued locally. A green API state confirms the REST API; a green Realtime state confirms live multi-device notifications.</div>
        <div style="display:flex;justify-content:space-between;gap:10px;">
          <button class="btn-refresh-status" style="background:#2563eb;color:#fff;border:0;padding:9px 14px;border-radius:6px;font-weight:600;cursor:pointer;">Refresh Supabase status</button>
          <button class="btn-close-modal-footer" style="background:#334155;color:#f8fafc;border:0;padding:9px 14px;border-radius:6px;cursor:pointer;">Close</button>
        </div>
      </div>`;
    document.body.appendChild(this.modalEl);
    this.modalEl.querySelectorAll('.btn-close-modal,.btn-close-modal-footer').forEach(button => button.addEventListener('click', () => {
      this.modalEl?.parentNode?.removeChild(this.modalEl);
    }));
    this.modalEl.querySelector('.btn-refresh-status')?.addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = 'Checking…';
      try {
        const platform = window.__APP__?.platform;
        const dg = platform?.dataGateway;
        const tenantId = diag.tenantId || null;
        if (dg?.authoritativeMode) {
          await dg.hydrateCollections(['orders','table_sessions','bill_revisions','invoices','payments','cancellation_requests','prepared_item_holds','stock_balances'], tenantId);
        }
        await this.connectivityManager._runProbe();
        await platform?.realtime?._initSupabaseRealtime?.();
      } catch (error) {
        this.connectivityManager.notifySupabaseRequest(false, error);
      } finally {
        const latest = this.connectivityManager.getDiagnostics();
        this.modalEl?.querySelector('.api-status')?.replaceChildren(document.createTextNode(latest.supabaseApiState || 'UNKNOWN'));
        this.modalEl?.querySelector('.realtime-status')?.replaceChildren(document.createTextNode(latest.realtimeState || 'UNKNOWN'));
        this.modalEl?.querySelector('.last-request')?.replaceChildren(document.createTextNode(time(latest.lastSuccessfulRequestAt)));
        this.modalEl?.querySelector('.last-error')?.replaceChildren(document.createTextNode(latest.lastOperationError || 'None recorded'));
        button.disabled = false;
        button.textContent = 'Refresh Supabase status';
      }
    });
  }

}
