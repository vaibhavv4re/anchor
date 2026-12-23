/**
 * RestaurantOS Capability - Retail Reports (Retail Phase 5 + Daywise Register & Export)
 *
 * Read-only reporting over retailProjectionService + retail_sales register.
 * Strictly isolated to business_unit === 'RETAIL' so Wine Store bills, payments,
 * complimentary sales, and CSV exports stay completely separate from Restaurant Cashier.
 */

import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';
import { retailProjectionService } from '../../../../../businessos/platform/retail/retailProjectionService.js';
import { retailSaleModel } from '../../../../../businessos/platform/retail/retailSaleModel.js';

export function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildRetailReportCsv(rows = [], meta = {}) {
  const headers = ['Date & Time', 'Sale #', 'Invoice #', 'Customer', 'Gross', 'Discount', 'Tax', 'Grand Total', 'Payment / Mode', 'Status', 'Cashier'];
  const lines = [headers.join(',')];
  rows.forEach(r => {
    lines.push([
      r.dateStr, r.saleNumber, r.invoiceNumber, r.customerName,
      r.gross.toFixed(2), r.discount.toFixed(2), r.tax.toFixed(2), r.grandTotal.toFixed(2),
      r.paymentDisplay, r.status, r.cashierName
    ].map(csvEscape).join(','));
  });
  if (meta.totals) {
    lines.push('');
    lines.push(['SUMMARY', `Range: ${meta.rangeLabel || ''}`, `Bills: ${rows.length}`, '',
      meta.totals.gross.toFixed(2), meta.totals.discount.toFixed(2), meta.totals.tax.toFixed(2), meta.totals.grandTotal.toFixed(2),
      `Complimentary: ${meta.totals.compCount} (Rs ${meta.totals.compTotal.toFixed(2)})`, '', ''
    ].map(csvEscape).join(','));
  }
  return lines.join('\r\n');
}

export class RetailReportsView {
  constructor(deps = {}) {
    this.deps = deps;
    this.platformEventBus = deps.platformEventBus || platformEventBus;
    this.container = null;
    this.session = null;
    this.tenantId = 'tenant_h0qc7wf';
    this.day = new Date().toISOString().slice(0, 10);
    this.rangePreset = 'day'; // 'day' | 'last7' | 'all'
    this.unsubscribeEvents = [];
    this._subscribed = false;
  }

  render(container, session = null) {
    this.container = container;
    this.session = session || {};
    this.tenantId = this.session.tenantId || this.session.tenant_id || 'tenant_h0qc7wf';
    if (!this._subscribed && this.platformEventBus && typeof this.platformEventBus.subscribe === 'function') {
      this._subscribed = true;
      ['retail:sale:checkout', 'retail:sale:refunded', 'retail:register:closed'].forEach(ev => {
        const u = this.platformEventBus.subscribe(ev, () => { if (this.container) this.update(); });
        if (typeof u === 'function') this.unsubscribeEvents.push(u);
      });
    }
    this.update();
    return container;
  }

  _esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  _inr(n) { return '₹' + (Math.round((parseFloat(n) || 0) * 100) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  _card(title, rows, accent) {
    return `<div class="card" style="border:1px solid var(--border-subtle); border-left:4px solid ${accent || 'var(--accent-primary)'}; border-radius:12px; background:var(--bg-surface); padding:14px 16px; flex:1; min-width:220px;">
      <div style="font-weight:800; font-size:0.92rem; margin-bottom:10px;">${title}</div>
      <div style="display:flex; flex-direction:column; gap:6px;">${rows.map(([k, v, c]) => `<div style="display:flex; justify-content:space-between; font-size:0.86rem;"><span style="color:var(--text-muted);">${k}</span><strong style="color:${c || 'var(--text-primary)'};">${v}</strong></div>`).join('')}</div>
    </div>`;
  }

  _filteredRegisterRows() {
    const sales = retailSaleModel.getAllSales(this.tenantId)
      .slice()
      .sort((a, b) => String(b.occurredAt || b.occurred_at || '').localeCompare(String(a.occurredAt || a.occurred_at || '')));

    const targetMs = new Date(`${this.day}T00:00:00`).getTime();
    const start7Ms = targetMs - 6 * 86400000;
    const endMs = targetMs + 86400000;

    return sales.filter(s => {
      if (this.rangePreset === 'all') return true;
      const raw = s.occurredAt || s.occurred_at || s.createdAt || '';
      const dStr = String(raw).slice(0, 10);
      if (this.rangePreset === 'day') return dStr === this.day;
      const t = new Date(raw).getTime();
      return Number.isFinite(t) && t >= start7Ms && t < endMs;
    }).map(s => {
      const tt = s.totals || {};
      const st = String(s.settlementType || s.settlement_type || 'STANDARD').toUpperCase();
      const compReason = s.complimentaryReason || s.complimentary_reason || '';
      const paymentDisplay = st === 'COMPLIMENTARY'
        ? `COMPLIMENTARY${compReason ? ' (' + compReason + ')' : ''}`
        : (s.paymentSummary || s.paymentMethod || s.payment_method || 'PAID');
      const rawDt = s.occurredAt || s.occurred_at || s.createdAt || '';
      const dtObj = new Date(rawDt);
      return {
        dateStr: Number.isFinite(dtObj.getTime()) ? dtObj.toLocaleString('en-IN') : '—',
        saleNumber: s.saleNumber || s.sale_number || '—',
        invoiceNumber: s.invoiceNumber || s.invoice_number || '—',
        customerName: s.customerName || s.customer_name || 'Walk-in',
        gross: Number(tt.grossSales || 0),
        discount: Number(tt.discountsTotal || 0),
        tax: Number(tt.totalTax || 0),
        grandTotal: Number(s.grandTotal ?? s.grand_total ?? tt.grandTotal ?? 0),
        isComplimentary: st === 'COMPLIMENTARY',
        paymentDisplay,
        status: st === 'COMPLIMENTARY' ? 'COMPLIMENTARY' : (s.status || 'CONFIRMED'),
        cashierName: s.operatorName || s.operator_name || '—'
      };
    });
  }

  _downloadCsv() {
    const rows = this._filteredRegisterRows();
    const totals = rows.reduce((acc, r) => {
      acc.gross += r.gross;
      acc.discount += r.discount;
      acc.tax += r.tax;
      acc.grandTotal += r.grandTotal;
      if (r.isComplimentary) { acc.compCount++; acc.compTotal += r.grandTotal; }
      return acc;
    }, { gross: 0, discount: 0, tax: 0, grandTotal: 0, compCount: 0, compTotal: 0 });
    const rangeLabel = this.rangePreset === 'all' ? 'all' : (this.rangePreset === 'last7' ? `last7-${this.day}` : this.day);
    const csv = buildRetailReportCsv(rows, { rangeLabel, totals });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `retail-report-${rangeLabel}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  update() {
    if (!this.container) return;
    const s = retailProjectionService;
    const sales = s.salesSummary(this.tenantId, { day: this.day });
    const stock = s.stockSummary(this.tenantId);
    const margin = s.marginSummary(this.tenantId, { day: this.day });
    const returns = s.returnsSummary(this.tenantId, { day: this.day });
    const reg = s.registerReconciliation(this.tenantId);
    const group = s.groupDaySummary(this.tenantId, { day: this.day });

    const regRows = this._filteredRegisterRows();
    const compRows = regRows.filter(r => r.isComplimentary);
    const compTotal = compRows.reduce((n, r) => n + r.grandTotal, 0);
    const open = reg.openShift && reg.openShift.summary;

    const presetBtn = (val, label) => `<button type="button" class="rp-preset" data-preset="${val}" style="padding:7px 11px; border-radius:7px; border:1px solid ${this.rangePreset === val ? 'var(--accent-primary)' : 'var(--border-subtle)'}; background:${this.rangePreset === val ? 'rgba(59,130,246,0.16)' : 'var(--bg-base)'}; color:var(--text-primary); font-size:0.78rem; font-weight:700; cursor:pointer;">${label}</button>`;

    this.container.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:16px; height:100%; overflow-y:auto;">
        <div style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:12px;">
          <div>
            <h3 style="margin:0; font-size:1.2rem; font-weight:800;">📊 Retail Reports</h3>
            <div style="font-size:0.8rem; color:var(--text-muted); margin-top:3px;">Wine Store only (strictly separate from Restaurant Cashier).</div>
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            ${presetBtn('day', 'Day')}
            ${presetBtn('last7', 'Last 7 Days')}
            ${presetBtn('all', 'All')}
            <input id="rp-day" type="date" value="${this._esc(this.day)}" style="padding:7px 10px; border-radius:8px; border:1px solid var(--border-subtle); background:var(--bg-base); color:var(--text-primary);"/>
            <button type="button" id="rp-download-csv" style="padding:8px 12px; border-radius:8px; border:1px solid #10b981; background:rgba(16,185,129,0.15); color:#6ee7b7; font-weight:700; cursor:pointer; font-size:0.8rem;">⬇ Download CSV</button>
          </div>
        </div>

        <div style="display:flex; gap:14px; flex-wrap:wrap;">
          ${this._card('🧾 Sales · ' + this.day, [
            ['Orders', sales.orders],
            ['Gross', this._inr(sales.gross)],
            ['Discounts', this._inr(sales.discounts)],
            ['Tax', this._inr(sales.tax)],
            ['Net sales', this._inr(sales.netSales), '#10b981'],
            ['Avg bill', this._inr(sales.avgBill)]
          ], '#10b981')}
          ${this._card('💳 By tender', [
            ['Cash', this._inr(sales.byTender.CASH)],
            ['UPI', this._inr(sales.byTender.UPI)],
            ['Card', this._inr(sales.byTender.CARD)],
            ['Complimentary', `${compRows.length} (${this._inr(compTotal)})`, '#f59e0b']
          ], '#3b82f6')}
          ${this._card('📦 Stock · LOC-RETAIL', [
            ['SKUs', stock.skus],
            ['On-hand units', stock.units],
            ['Stock value', this._inr(stock.value)],
            ['Out of stock', stock.out, stock.out ? '#ef4444' : 'var(--text-primary)'],
            ['Low stock', stock.low, stock.low ? '#f59e0b' : 'var(--text-primary)']
          ], '#f59e0b')}
          ${this._card('📈 Margin', [
            ['Revenue (ex-tax)', this._inr(margin.revenue)],
            ['COGS (at cost)', this._inr(margin.cogs)],
            ['Gross margin', this._inr(margin.margin), '#10b981'],
            ['Margin %', margin.marginPct + '%']
          ], '#8b5cf6')}
          ${this._card('↩️ Returns', [
            ['Refunds today', returns.count],
            ['Refund value', this._inr(returns.value), '#ef4444'],
            ['Fully refunded sales', returns.fullyRefundedSales]
          ], '#ef4444')}
        </div>

        <div class="card" style="border:1px solid var(--border-subtle); border-radius:12px; background:var(--bg-surface); padding:16px; overflow-x:auto;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; gap:10px;">
            <div style="font-weight:800; font-size:0.92rem;">📋 Retail Sales Register (${regRows.length})</div>
            <span style="font-size:0.74rem; color:var(--text-muted);">Range: ${this.rangePreset === 'all' ? 'All dates' : (this.rangePreset === 'last7' ? `7 days ending ${this.day}` : this.day)}</span>
          </div>
          <table style="width:100%; border-collapse:collapse; font-size:0.8rem; min-width:960px;">
            <thead><tr style="background:var(--bg-surface-2); color:var(--text-muted); text-align:left;">
              <th style="padding:8px 10px;">Date &amp; Time</th>
              <th style="padding:8px 10px;">Sale #</th>
              <th style="padding:8px 10px;">Invoice #</th>
              <th style="padding:8px 10px;">Customer</th>
              <th style="padding:8px 10px; text-align:right;">Gross</th>
              <th style="padding:8px 10px; text-align:right;">Discount</th>
              <th style="padding:8px 10px; text-align:right;">Tax</th>
              <th style="padding:8px 10px; text-align:right;">Total</th>
              <th style="padding:8px 10px;">Payment / Mode</th>
              <th style="padding:8px 10px;">Status</th>
              <th style="padding:8px 10px;">Cashier</th>
            </tr></thead>
            <tbody>
              ${regRows.map(r => `<tr style="border-top:1px solid var(--border-subtle);">
                <td style="padding:7px 10px; color:var(--text-muted); white-space:nowrap;">${this._esc(r.dateStr)}</td>
                <td style="padding:7px 10px; font-family:monospace;">${this._esc(r.saleNumber)}</td>
                <td style="padding:7px 10px; font-family:monospace;">${this._esc(r.invoiceNumber)}</td>
                <td style="padding:7px 10px;">${this._esc(r.customerName)}</td>
                <td style="padding:7px 10px; text-align:right;">${this._inr(r.gross)}</td>
                <td style="padding:7px 10px; text-align:right;">${this._inr(r.discount)}</td>
                <td style="padding:7px 10px; text-align:right;">${this._inr(r.tax)}</td>
                <td style="padding:7px 10px; text-align:right; font-weight:700;">${this._inr(r.grandTotal)}</td>
                <td style="padding:7px 10px;">${this._esc(r.paymentDisplay)}</td>
                <td style="padding:7px 10px; font-weight:700; color:${r.isComplimentary ? '#f59e0b' : '#10b981'};">${this._esc(r.status)}</td>
                <td style="padding:7px 10px;">${this._esc(r.cashierName)}</td>
              </tr>`).join('') || `<tr><td colspan="11" style="padding:20px; text-align:center; color:var(--text-muted);">No retail sales for this period.</td></tr>`}
            </tbody>
          </table>
        </div>

        <div class="card" style="border:1px solid var(--border-subtle); border-radius:12px; background:var(--bg-surface); padding:16px;">
          <div style="font-weight:800; font-size:0.92rem; margin-bottom:10px;">💵 Register Reconciliation</div>
          ${open ? `<div style="display:flex; gap:16px; flex-wrap:wrap; font-size:0.86rem; margin-bottom:12px;">
              <div><span style="color:var(--text-muted);">Open shift · expected cash</span> <strong>${this._inr(open.expectedCash)}</strong></div>
              <div><span style="color:var(--text-muted);">Cash sales</span> <strong>${this._inr(open.cashSales)}</strong></div>
              <div><span style="color:var(--text-muted);">Refunds</span> <strong>${this._inr(open.totalRefunds)}</strong></div>
              <div><span style="color:var(--text-muted);">Cash In / Out</span> <strong>${this._inr(open.cashIn)} / ${this._inr(open.cashOut)}</strong></div>
            </div>` : `<div style="color:var(--text-muted); font-size:0.85rem; margin-bottom:12px;">No open shift on RETAIL-01.</div>`}
          <table style="width:100%; border-collapse:collapse; font-size:0.84rem;">
            <thead><tr style="background:var(--bg-surface-2); color:var(--text-muted); text-align:left;">
              <th style="padding:8px 12px;">Closed shift</th><th style="padding:8px 12px; text-align:right;">Expected</th><th style="padding:8px 12px; text-align:right;">Physical</th><th style="padding:8px 12px; text-align:right;">Variance</th><th style="padding:8px 12px;">Result</th>
            </tr></thead>
            <tbody>
              ${reg.closedShifts.map(c => `<tr style="border-top:1px solid var(--border-subtle);">
                <td style="padding:8px 12px; color:var(--text-muted);">${this._esc((c.closedAt || '').slice(0, 16).replace('T', ' '))}</td>
                <td style="padding:8px 12px; text-align:right;">${this._inr(c.expectedCash)}</td>
                <td style="padding:8px 12px; text-align:right;">${this._inr(c.physicalClosing)}</td>
                <td style="padding:8px 12px; text-align:right; font-weight:700; color:${c.balanced ? '#10b981' : '#ef4444'};">${this._inr(c.variance)}</td>
                <td style="padding:8px 12px; color:${c.balanced ? '#10b981' : '#ef4444'}; font-weight:800; font-size:0.78rem;">${c.balanced ? 'BALANCED' : 'OUT'}</td>
              </tr>`).join('') || `<tr><td colspan="5" style="padding:18px; text-align:center; color:var(--text-muted);">No closed shifts yet.</td></tr>`}
            </tbody>
          </table>
        </div>

        <div class="card" style="border:1px solid var(--border-subtle); border-radius:12px; background:var(--bg-surface); padding:16px;">
          <div style="font-weight:800; font-size:0.92rem; margin-bottom:10px;">🏬 Group Day Summary · ${this._esc(this.day)}</div>
          <table style="width:100%; border-collapse:collapse; font-size:0.88rem;">
            <thead><tr style="background:var(--bg-surface-2); color:var(--text-muted); text-align:right;">
              <th style="padding:9px 12px; text-align:left;">Business unit</th><th style="padding:9px 12px; text-align:right;">Invoices</th><th style="padding:9px 12px; text-align:right;">Sales</th><th style="padding:9px 12px; text-align:right;">Collections</th>
            </tr></thead>
            <tbody>
              <tr style="border-top:1px solid var(--border-subtle);"><td style="padding:9px 12px; text-align:left; font-weight:700;">🍷 RETAIL</td><td style="padding:9px 12px; text-align:right;">${group.retail.documents}</td><td style="padding:9px 12px; text-align:right;">${this._inr(group.retail.sales)}</td><td style="padding:9px 12px; text-align:right;">${this._inr(group.retail.collections)}</td></tr>
              <tr style="border-top:1px solid var(--border-subtle);"><td style="padding:9px 12px; text-align:left; font-weight:700;">🍽️ RESTAURANT</td><td style="padding:9px 12px; text-align:right;">${group.restaurant.documents}</td><td style="padding:9px 12px; text-align:right;">${this._inr(group.restaurant.sales)}</td><td style="padding:9px 12px; text-align:right;">${this._inr(group.restaurant.collections)}</td></tr>
              <tr style="border-top:2px solid var(--border-subtle); background:var(--bg-surface-2);"><td style="padding:9px 12px; text-align:left; font-weight:800;">TOTAL GROUP</td><td style="padding:9px 12px; text-align:right; font-weight:800;">${group.total.documents}</td><td style="padding:9px 12px; text-align:right; font-weight:800;">${this._inr(group.total.sales)}</td><td style="padding:9px 12px; text-align:right; font-weight:800;">${this._inr(group.total.collections)}</td></tr>
            </tbody>
          </table>
          <div style="margin-top:8px; font-size:0.76rem; color:var(--text-muted);">Buckets are split by business_unit; retail and restaurant figures are kept strictly separate.</div>
        </div>
      </div>`;

    this._bind();
  }

  _bind() {
    const c = this.container; if (!c) return;
    const day = c.querySelector('#rp-day');
    if (day) day.addEventListener('change', e => { this.day = e.target.value || this.day; this.update(); });
    c.querySelectorAll('.rp-preset').forEach(btn => btn.addEventListener('click', () => {
      this.rangePreset = btn.dataset.preset;
      this.update();
    }));
    const dl = c.querySelector('#rp-download-csv');
    if (dl) dl.addEventListener('click', () => this._downloadCsv());
  }

  destroy() {
    (this.unsubscribeEvents || []).forEach(u => { if (typeof u === 'function') u(); });
    this.unsubscribeEvents = [];
  }
}
