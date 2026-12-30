/**
 * Capability Group 5 - Cashier Transaction-Control Workspace
 * Dedicated transaction-control station for bill inbox inspection, bill revisions, recall to waiter, FY GST invoice issuance, and payment settlement.
 * Preserves existing billing visual language from RunningBillModal & ActiveSessionView.
 * Provides tabbed Inbox filtering, state-aware action bars, Invoice & Bills, Payments Ledger, Day Summary, and CA Session Audit Trail Modal.
 */

import { offlineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { sessionModel } from '../../../../../businessos/platform/session/sessionModel.js';
import { tableMasterModel, getTableDisplayLabel } from '../../../../../businessos/platform/layout/tableMasterModel.js';
import { sessionProjectionService } from '../../../../../businessos/platform/session/sessionProjectionService.js';
import { sessionStateMachine, SessionMilestones } from '../../../../../businessos/platform/session/sessionStateMachine.js';
import { tableStateMachine, PhysicalTableStates } from '../../../../../businessos/platform/table_state/tableStateMachine.js';
import { platformEventBus } from '../../../../../businessos/platform/events/platformEvents.js';
import { billRevisionModel } from '../../../../../businessos/platform/billing/billRevisionModel.js';
import { invoiceModel } from '../../../../../businessos/platform/billing/invoiceModel.js';
import { paymentModel } from '../../../../../businessos/platform/billing/paymentModel.js';
import { invoiceCorrectionModel } from '../../../../../businessos/platform/billing/invoiceCorrectionModel.js';
import { commercialWaiverModel } from '../../../../../businessos/platform/billing/commercialWaiverModel.js';
import { hasInvoiceIssuedInPeriod, calculateCeilingRoundOff } from '../../../../../businessos/platform/billing/billReportingUtils.js';
import { invoiceCorrectionDocumentModel } from '../../../../../businessos/platform/billing/invoiceCorrectionDocumentModel.js';
import { printHtmlDocument } from '../../../shared/printing/standardPrint.js';
import { sessionAuditModel } from '../../../../../businessos/platform/session/sessionAuditModel.js';
import { tenantModel } from '../../../../../businessos/platform/tenant/tenantModel.js';
import { TaxInvoicePrintModal } from './TaxInvoicePrintModal.js';
import { accountingProjectionService } from '../../../../../businessos/platform/accounting/accountingProjectionService.js';
import { CashRegisterPanel } from '../../common/ui/CashRegisterPanel.js';
import { cashRegisterModel } from '../../../../../businessos/platform/retail/cashRegisterModel.js';
import { CashierEmergencyBillModal } from './CashierEmergencyBillModal.js';
import { CashierBillEditModal } from './CashierBillEditModal.js';

export function formatIssuedInvoicePopupMessage(serverRes) {
  const invs = Array.isArray(serverRes?.invoices) && serverRes.invoices.length
    ? serverRes.invoices
    : (serverRes?.invoice ? [serverRes.invoice] : []);
  const foodInv = invs.find(i => String(i.billClass || i.bill_class || '').toUpperCase() === 'FOOD') || null;
  const barInv = invs.find(i => String(i.billClass || i.bill_class || '').toUpperCase() === 'BAR') || null;
  const payable = Number(
    serverRes?.billRevision?.grandTotalPayable
    ?? invs[0]?.settlementGrandTotalPayable
    ?? invs[0]?.grandTotalPayable
    ?? invs[0]?.grandTotal
    ?? 0
  );
  if (foodInv && barInv) {
    return `Official invoices generated: Food GST ${foodInv.invoiceNumber} + Bar VAT ${barInv.invoiceNumber}. Combined payable ₹${payable.toFixed(2)}.`;
  }
  const single = invs[0] || {};
  const singlePayable = Number(single.grandTotalPayable ?? payable);
  return `Official tax invoice ${single.invoiceNumber} generated. Payable ₹${singlePayable.toFixed(2)}.`;
}

export function resolveIncludeServiceCharge(rev) {
  if (!rev) return true;
  if (typeof rev.serviceChargeApplied === 'boolean') return rev.serviceChargeApplied;
  if (rev.billingSource === 'CASHIER') return rev.serviceChargeApplied !== false;
  const amt = rev.serviceChargeAmount ?? rev.service_charge_amount;
  if (amt !== undefined && amt !== null && Number.isFinite(Number(amt))) return Number(amt) > 0;
  return true;
}

export function isRestaurantInvoice(inv) {
  if (!inv || typeof inv !== 'object') return false;
  const bu = String(inv.businessUnit || inv.business_unit || '').toUpperCase();
  const bc = String(inv.billClass || inv.bill_class || '').toUpperCase();
  const invNo = String(inv.invoiceNumber || inv.invoice_number || '');
  if (bu === 'RETAIL' || bc === 'RETAIL') return false;
  if (/^INV\/.*R$/i.test(invNo)) return false;
  return true;
}

export function isRestaurantPayment(pay) {
  if (!pay || typeof pay !== 'object') return false;
  const bu = String(pay.businessUnit || pay.business_unit || '').toUpperCase();
  const src = String(pay.source || '').toUpperCase();
  const invNo = String(pay.invoiceNumber || pay.invoice_number || '');
  if (bu === 'RETAIL' || src === 'RETAIL_SALE') return false;
  if (/^INV\/.*R$/i.test(invNo)) return false;
  return true;
}

export class CashierWorkspaceView {
  constructor(deps = {}) {
    this.container = null;
    this.mountEl = null;
    this.selectedSessionId = null;
    this.selectedRevisionIndex = null;
    this.activeMainTab = 'inbox'; // 'inbox' | 'invoices' | 'payments' | 'reports' | 'shift'
    this.inboxSubTab = 'needs_review'; // 'needs_review' | 'recalled' | 'awaiting_payment' | 'settled' | 'all'
    this.dateFilter = 'today'; // legacy inbox filter; inbox remains unchanged
    this.viewDateFilters = {
      invoices: { preset: 'today', from: '', to: '' },
      payments: { preset: 'today', from: '', to: '' },
      reports: { preset: 'today', from: '', to: '' }
    };
    this.searchQuery = '';
    this.viewSearchQueries = { invoices: '', payments: '', reports: '' };
    this.paymentMethodFilters = { payments: 'ALL', reports: 'ALL' };
    this.exportFormats = { invoices: 'csv', payments: 'csv', reports: 'csv' };
    this.selectedReportRows = { invoices: new Set(), payments: new Set(), reports: new Set() };
    this.authEngine = deps.authEngine || null;
    this.platformEventBus = deps.platformEventBus || platformEventBus;
    this.unsubscribeEvents = [];
    this._shiftPanel = null;
    this._serviceChargeChoices = new Map();
  }

  filterRecordsByDateRange(records, dateRange = 'today', dateField = 'issuedAt') {
    if (!Array.isArray(records)) return [];
    if (dateRange === 'all') return records;

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const todayEnd = todayStart + (24 * 60 * 60 * 1000) - 1;

    const yesterdayStart = todayStart - (24 * 60 * 60 * 1000);
    const yesterdayEnd = todayStart - 1;

    const weekStart = todayStart - (7 * 24 * 60 * 60 * 1000);
    const monthStart = todayStart - (30 * 24 * 60 * 60 * 1000);

    return records.filter(r => {
      const rawDate = r[dateField] || r.issuedAt || r.receivedAt || r.createdAt || r.created_at;
      if (!rawDate) return false;
      const t = new Date(rawDate).getTime();
      if (isNaN(t)) return false;

      if (dateRange === 'today') {
        return t >= todayStart && t <= todayEnd;
      } else if (dateRange === 'yesterday') {
        return t >= yesterdayStart && t <= yesterdayEnd;
      } else if (dateRange === 'week') {
        return t >= weekStart && t <= todayEnd;
      } else if (dateRange === 'month') {
        return t >= monthStart && t <= todayEnd;
      }
      return true;
    });
  }

  getViewDateFilter(view) {
    return this.viewDateFilters[view] || { preset: 'today', from: '', to: '' };
  }

  filterViewRecords(records, view, dateField) {
    const filter = this.getViewDateFilter(view);
    if (!Array.isArray(records)) return [];
    if (filter.from || filter.to) {
      const from = filter.from ? new Date(filter.from + 'T00:00:00').getTime() : -Infinity;
      const to = filter.to ? new Date(filter.to + 'T23:59:59.999').getTime() : Infinity;
      return records.filter(record => {
        const raw = record[dateField] || record[dateField.replace(/[A-Z]/g, m => '_' + m.toLowerCase())] || record.createdAt || record.created_at;
        const time = raw ? new Date(raw).getTime() : NaN;
        return Number.isFinite(time) && time >= from && time <= to;
      });
    }
    return this.filterRecordsByDateRange(records, filter.preset, dateField);
  }

  renderDateFilterBar(view) {
    const filter = this.getViewDateFilter(view);
    const selectedCount = (this.selectedReportRows[view] || new Set()).size;
    const exportFormat = this.exportFormats[view] || 'csv';
    const filters = [
      { id: 'today', label: 'Today' }, { id: 'yesterday', label: 'Yesterday' },
      { id: 'week', label: 'Last 7 Days' }, { id: 'month', label: 'Last 30 Days' }, { id: 'all', label: 'All Time' }
    ];
    return `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;background:var(--bg-surface-1);border:1px solid var(--border-subtle);border-radius:12px;box-shadow:var(--shadow-sm);">
        <div style="display:flex;align-items:center;gap:3px;padding:3px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);border-radius:8px;">
          ${filters.map(f => `<button class="btn-date-filter" data-date-view="${view}" data-date-filter="${f.id}" style="padding:6px 9px;font-size:.73rem;font-weight:700;border-radius:6px;cursor:pointer;background:${!filter.from && !filter.to && filter.preset===f.id?'var(--accent-primary)':'transparent'};color:${!filter.from && !filter.to && filter.preset===f.id?'#fff':'var(--text-secondary)'};border:none;">${f.label}</button>`).join('')}
        </div>
        <label style="font-size:.72rem;color:var(--text-muted);">From <input type="date" class="input-field date-range-input" data-date-view="${view}" data-date-bound="from" value="${filter.from}" style="padding:5px 6px;width:130px;"></label>
        <label style="font-size:.72rem;color:var(--text-muted);">To <input type="date" class="input-field date-range-input" data-date-view="${view}" data-date-bound="to" value="${filter.to}" style="padding:5px 6px;width:130px;"></label>
        <button class="btn-secondary btn-clear-date-range" data-date-view="${view}" style="padding:5px 8px;font-size:.72rem;">Clear</button>
        <select class="input-field export-format-select" data-export-view="${view}" style="padding:6px 8px;font-size:.75rem;width:90px;">
          <option value="csv" ${exportFormat==='csv'?'selected':''}>CSV</option><option value="xls" ${exportFormat==='xls'?'selected':''}>Excel</option>
        </select>
        <button class="btn-primary btn-export-data" data-export-view="${view}" style="padding:6px 11px;font-size:.75rem;font-weight:800;">${selectedCount?`↓ Download Selected (${selectedCount})`:'↓ Download Report'}</button>
      </div>`;
  }

  getCashierTableLabel(...records) {
    for (const record of records) {
      if (!record) continue;
      const lookup = record.tableId || record.table_id || record.tableCode || record.table_code
        || record.tableNumber || record.table_number;
      const master = lookup != null ? tableMasterModel.getTableMaster(lookup) : null;
      const label = master ? getTableDisplayLabel(master) : getTableDisplayLabel(record);
      if (label) return label;
    }
    return '—';
  }

  getExportRows(view) {
    const tenant = tenantModel.getPrimaryTenant() || {};
    const tenantId = tenant.tenantId || 'tenant_h0qc7wf';
    const dateFiltered = (records, dateField) => this.filterViewRecords(records, view, dateField);
    const q = String(this.viewSearchQueries[view] || '').trim().toLowerCase();
    const method = this.paymentMethodFilters[view] || 'ALL';
    const matchText = values => !q || values.some(v => String(v ?? '').toLowerCase().includes(q));
    if (view === 'invoices') {
      const allInvoices=invoiceModel.getAllInvoices(tenantId).filter(isRestaurantInvoice), records=dateFiltered(allInvoices,'issuedAt')
        .filter(i => matchText([i.invoiceNumber,i.billNumber,i.tableNumber,i.cashierName,i.billClass]));
      const revisions=(offlineStore.getCollection('bill_revisions')||[]).filter(r=>(r.tenantId||r.tenant_id)===tenantId);
      const groups=new Map();
      allInvoices.forEach(inv=>{const sid=inv.sessionId||inv.session_id;if(!sid)return;if(!groups.has(sid))groups.set(sid,[]);groups.get(sid).push(inv);});
      const revisionMap=new Map();
      revisions.forEach(rev=>{const sid=rev.sessionId||rev.session_id;if(!sid)return;const old=revisionMap.get(sid);if(!old||Number(rev.revisionNumber||rev.revision_number||0)>=Number(old.revisionNumber||old.revision_number||0))revisionMap.set(sid,rev);});
      const classFor=inv=>{const explicit=String(inv.billClass||'').toUpperCase();if(explicit==='FOOD'||explicit==='BAR')return explicit;const status=this.getBillFiscalInvoiceStatus(revisionMap.get(inv.sessionId||inv.session_id),groups.get(inv.sessionId||inv.session_id)||[inv]);return status.expectedClasses.length===1?status.expectedClasses[0]:null;};
      return { fields:['Invoice Number','Type','Financial Year','Bill Number','Table','Taxable Value','Grand Total','Cashier','Invoice Issued At'], keys:records.map(i=>String(i.id||i.invoiceNumber||i.invoice_number||'')),
        rows:records.map(i=>[i.invoiceNumber||i.invoice_number||'',classFor(i)==='BAR'?'Liquor':classFor(i)==='FOOD'?'Food':'Unclassified',i.financialYear||'',i.billNumber||'',this.getCashierTableLabel(i),Number(i.taxableAmount||0),Number(i.grandTotal||0),i.cashierName||'',i.issuedAt||i.issued_at||i.createdAt||i.created_at||'']),
        filename:'invoice-register' };
    }
    if (view === 'payments') {
      const records = dateFiltered(paymentModel.getAllPayments(tenantId).filter(isRestaurantPayment), 'receivedAt')
        .filter(p => (method==='ALL'||String(p.paymentMethod||p.payment_method||'').toUpperCase()===method) &&
          matchText([p.paymentId,p.invoiceNumber,p.billNumber,p.tableNumber,p.paymentMethod,p.referenceNo,p.receivedByName]));
      return { fields:['Payment ID','Date & Time','Bill Number','Invoice Number','Table','Payment Method','Reference Number','Amount','Cashier'], keys:records.map(p=>String(p.paymentId||p.id||'')),
        rows:records.map(p=>[p.paymentId||p.id||'',p.receivedAt||p.createdAt||'',p.billNumber||'',p.invoiceNumber||p.invoice_number||'',this.getCashierTableLabel(p),p.paymentMethod||p.payment_method||'',p.referenceNo||p.reference_no||'',Number(p.amount||0),p.receivedByName||'']),
        filename:'payments-ledger' };
    }
    const allInvoices = invoiceModel.getAllInvoices(tenantId).filter(isRestaurantInvoice);
    const invoices = dateFiltered(allInvoices,'issuedAt');
    const allPayments = paymentModel.getAllPayments(tenantId).filter(isRestaurantPayment);
    const sessions = sessionModel.getAllSessions(tenantId);
    const sessionMap = new Map(sessions.map(s=>[s.id||s.sessionId,s]));
    const revisions = (offlineStore.getCollection('bill_revisions')||[]).filter(r=>(r.tenantId||r.tenant_id)===tenantId);
    const allBySession = new Map();
    allInvoices.forEach(i=>{const sid=i.sessionId||i.session_id;if(!sid)return;if(!allBySession.has(sid))allBySession.set(sid,[]);allBySession.get(sid).push(i);});
    const groups = new Map();
    invoices.forEach(i=>{
      const sid=i.sessionId||i.session_id;
      if(!sid)return;
      if(!groups.has(sid))groups.set(sid,{sid,invoices:allBySession.get(sid)||[],session:sessionMap.get(sid)||{}});
    });
    const rows = Array.from(groups.values()).map(g=>{
      const invs=g.invoices, ps=allPayments.filter(p=>(p.sessionId||p.session_id)===g.sid);
      const revRows=revisions.filter(r=>(r.sessionId||r.session_id)===g.sid).sort((a,b)=>Number(a.revisionNumber||a.revision_number||0)-Number(b.revisionNumber||b.revision_number||0));
      const latest=revRows[revRows.length-1]||{};
      const fiscal=this.getBillFiscalInvoiceStatus(latest,invs);
      const comp=String(latest.settlementType||latest.settlement_type||'').toUpperCase()==='COMPLIMENTARY';
      const revisionValue=Number(latest.grandTotal);
      const combinedValue=Number(invs.find(i=>Number.isFinite(Number(i.combinedGrandTotal)))?.combinedGrandTotal);
      const billValue=Number.isFinite(revisionValue)&&revisionValue>0?revisionValue:(Number.isFinite(combinedValue)&&combinedValue>0?combinedValue:invs.reduce((n,i)=>n+Number(i.grandTotal||i.grand_total||0),0));
      const selected=ps.filter(p=>method==='ALL'||String(p.paymentMethod||p.payment_method||'').toUpperCase()===method);
      const collected=ps.reduce((n,p)=>n+Number(p.amount||0),0);
      const latestIssuedAt=invs.map(i=>i.issuedAt||i.createdAt||i.created_at).filter(Boolean).sort().slice(-1)[0]||'';
      const waivers=commercialWaiverModel.getForSession(g.sid,tenantId);
      const waived=waivers.reduce((n,w)=>n+Number(w.amount||0),0);
      const outstanding=Math.max(0,Math.round((billValue-collected-waived)*100)/100);
      const guest=Number(g.session.guestCount??g.session.guest_count)||0;
      const billNo=invs[0]?.billNumber||latest.billNumber||'';
      const settlementStatus=comp?'COMPLIMENTARY':(outstanding<=0.01?(waived>0?'SETTLED WITH WAIVER':'PAID'):(collected>0?'PARTIAL':'UNPAID'));
      return {g,invs,ps,latest,comp,billValue,collected,waivers,waived,outstanding,settlementStatus,guest,billNo,selected,fiscal,latestIssuedAt};
    }).filter(r=>(method==='ALL'||r.selected.length>0)&&matchText([r.billNo,r.sid,r.g.session.tableNumber,r.invs.map(i=>i.invoiceNumber).join(' '),r.invs[0]?.cashierName]));
    return { fields:['Bill Number','Bill Finalized At','Food Invoice','Food Invoice Issued At','Liquor Invoice','Liquor Invoice Issued At','Table','Pax','Invoice Integrity','Bill Value','Discount','Settlement Status','Payment Methods','Collected to Date','Waived','Waiver Reasons','Outstanding','Avg Spend / Pax','Cashier'], keys:rows.map(r=>String(r.g.sid)),
      rows:rows.map(r=>[r.billNo,r.latest.finalizedAt||r.latest.finalized_at||r.latest.createdAt||r.latest.created_at||'',r.fiscal.foodInvoice?.invoiceNumber||'',r.fiscal.foodInvoice?(r.fiscal.foodInvoice.issuedAt||r.fiscal.foodInvoice.issued_at||r.fiscal.foodInvoice.createdAt||r.fiscal.foodInvoice.created_at||''):'',r.fiscal.barInvoice?.invoiceNumber||'',r.fiscal.barInvoice?(r.fiscal.barInvoice.issuedAt||r.fiscal.barInvoice.issued_at||r.fiscal.barInvoice.createdAt||r.fiscal.barInvoice.created_at||''):'',this.getCashierTableLabel(r.g.session,r.invs[0]),r.guest||'Not recorded',r.fiscal.label,r.billValue,
        r.invs.reduce((n,i)=>n+Number(i.discountsTotal||0),0),
        r.settlementStatus,
        Array.from(new Set(r.ps.map(p=>String(p.paymentMethod||p.payment_method||'').toUpperCase()))).join(' + ')||'—',
        r.collected,r.waived,r.waivers.map(w=>w.reason).join(' | '),r.comp?0:r.outstanding,r.guest?r.billValue/r.guest:'',r.invs[0]?.cashierName||'']),
      filename:'cashier-bill-report' };
  }

  exportViewData(view) {
    const config=this.getExportRows(view);
    const selected=this.selectedReportRows[view]||new Set();
    if(selected.size){const keep=[];(config.keys||[]).forEach((key,index)=>{if(selected.has(key))keep.push(index);});config.rows=config.rows.filter((_,index)=>keep.includes(index));}
    const quote=value=>'"'+String(value==null?'':value).replace(/"/g,'""')+'"';
    if(!config.rows.length){alert(selected.size?'No selected records match the current filters.':'No records match the current filters.');return;}
    const rows=[config.fields,...config.rows];
    const csv='\ufeff'+rows.map(row=>row.map(quote).join(',')).join('\r\n');
    const htmlEscape=value=>String(value==null?'':value).replace(/[&<>]/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[ch]));
    const html='<html><head><meta charset="UTF-8"></head><body><table border="1"><thead><tr>'+config.fields.map(v=>'<th>'+htmlEscape(v)+'</th>').join('')+'</tr></thead><tbody>'+config.rows.map(row=>'<tr>'+row.map(v=>'<td>'+htmlEscape(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table></body></html>';
    const format=this.exportFormats[view]||'csv';
    const blob=new Blob([format==='xls'?'\ufeff'+html:csv],{type:format==='xls'?'application/vnd.ms-excel;charset=utf-8;':'text/csv;charset=utf-8;'});
    const url=URL.createObjectURL(blob),link=document.createElement('a');
    link.href=url;link.download=config.filename+'.'+(format==='xls'?'xls':'csv');
    document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
  }

  render(mountEl, sessionUser = null, subView = 'inbox') {
    this.mountEl = mountEl;
    if (subView && subView !== 'cashier' && subView !== 'auto') {
      this.activeMainTab = subView;
    }
    this.container = document.createElement('div');
    this.container.className = 'cashier-workspace animate-fade-in';
    this.container.style.cssText = 'display:flex; flex-direction:column; width:100%; height:100%; min-height:calc(100vh - 70px); background:var(--bg-app); color:var(--text-primary);';

    this.subscribeEvents();
    this.updateContent(sessionUser);

    // Phase 6: authoritative cloud fetch on mount so a fresh browser sees
    // persisted sessions/orders/bills without waiting for boot hydrate.
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform && window.__APP__.platform.dataGateway) {
      const dg = window.__APP__.platform.dataGateway;
      const tenantId = (sessionUser && sessionUser.tenantId) || undefined;
      const refreshFn = typeof dg.refreshForWorkspace === 'function'
        ? dg.refreshForWorkspace('cashier', ['table_sessions', 'orders', 'bill_revisions', 'invoices', 'payments', 'invoice_corrections', 'cash_registers', 'register_transactions'], tenantId)
        : dg.hydrateCollections(['table_sessions', 'bill_revisions', 'invoices', 'payments', 'orders', 'cash_registers', 'register_transactions'], tenantId);
      refreshFn.then(() => this.updateContent(sessionUser))
        .catch(err => console.warn('[CashierWorkspaceView] Hydration error:', err));
    }

    return this.container;
  }

  subscribeEvents() {
    if (this.unsubscribeEvents.length > 0) return;

    const refresh = () => {
      if (this.container && this.mountEl) {
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        this.updateContent(sessionUser);
      }
    };

    const unsub1 = this.platformEventBus.subscribe('bill:finalized', refresh);
    const unsub2 = this.platformEventBus.subscribe('bill:recalled', refresh);
    const unsub3 = this.platformEventBus.subscribe('bill:reopened', refresh);
    const unsub4 = this.platformEventBus.subscribe('invoice:issued', refresh);
    const unsub5 = this.platformEventBus.subscribe('payment:recorded', refresh);
    const unsubComp = this.platformEventBus.subscribe('complimentary:settled', refresh);
    const unsub6 = this.platformEventBus.subscribe('session:milestone:changed', refresh);
    const unsub7 = this.platformEventBus.subscribe('bill:revision:created', refresh);
    const unsub8 = this.platformEventBus.subscribe('session:projection:updated', refresh);
    const unsub9 = this.platformEventBus.subscribe('data:changed', refresh);
    const unsub10 = this.platformEventBus.subscribe('order:confirmed', refresh);

    this.unsubscribeEvents.push(unsub1, unsub2, unsub3, unsub4, unsub5, unsub6, unsub7, unsub8, unsub9, unsub10, unsubComp);
  }

  getAllBillSessions() {
    const allSessions = sessionModel.getAllSessions() || [];
    const tenant = tenantModel.getPrimaryTenant() || {};
    const tenantId = tenant.tenantId || 'tenant_h0qc7wf';

    return allSessions.filter(s => {
      if (s.status === 'CLOSED') return false;
      const revisions = billRevisionModel.getRevisionsForSession(s.id, tenantId);
      const invoice = invoiceModel.getInvoiceForSession(s.id, tenantId);
      const payment = paymentModel.getPaymentForSession(s.id, tenantId);
      return revisions.length > 0 || invoice !== null || payment !== null || s.status === SessionMilestones.BILL_GENERATED || s.status === SessionMilestones.WAITER_REVISION_REQUIRED;
    });
  }

  getFilteredSessions() {
    const sessions = this.getAllBillSessions();
    const tenant = tenantModel.getPrimaryTenant() || {};
    const tenantId = tenant.tenantId || 'tenant_h0qc7wf';

    return sessions.filter(s => {
      const revisions = billRevisionModel.getRevisionsForSession(s.id, tenantId);
      const latestRev = revisions.length > 0 ? revisions[revisions.length - 1] : null;
      const invoice = invoiceModel.getInvoiceForSession(s.id, tenantId);
      const payment = paymentModel.getPaymentForSession(s.id, tenantId);

      const isPaid = payment !== null || (latestRev && latestRev.paymentStatus === 'PAID') || s.status === SessionMilestones.PAYMENT_RECEIVED || s.billStatus === 'PAID';
      const isRecalled = s.status === SessionMilestones.WAITER_REVISION_REQUIRED || (latestRev && latestRev.revisionStatus === 'RECALLED');
      const isIssued = (invoice !== null || (latestRev && latestRev.invoiceStatus === 'ISSUED')) && !isPaid;

      if (this.inboxSubTab === 'needs_review') {
        return !isPaid && !isRecalled && !isIssued;
      } else if (this.inboxSubTab === 'recalled') {
        return isRecalled;
      } else if (this.inboxSubTab === 'awaiting_payment') {
        return isIssued && !isPaid;
      } else if (this.inboxSubTab === 'settled') {
        return isPaid;
      }
      return true; // 'all'
    });
  }

  getKPICounts() {
    const sessions = this.getAllBillSessions();
    const tenant = tenantModel.getPrimaryTenant() || {};
    const tenantId = tenant.tenantId || 'tenant_h0qc7wf';

    let needsReview = 0;
    let recalled = 0;
    let awaitingPayment = 0;
    let settled = 0;

    sessions.forEach(s => {
      const revisions = billRevisionModel.getRevisionsForSession(s.id, tenantId);
      const latestRev = revisions.length > 0 ? revisions[revisions.length - 1] : null;
      const invoice = invoiceModel.getInvoiceForSession(s.id, tenantId);
      const payment = paymentModel.getPaymentForSession(s.id, tenantId);

      const isPaid = payment !== null || (latestRev && latestRev.paymentStatus === 'PAID') || s.status === SessionMilestones.PAYMENT_RECEIVED || s.billStatus === 'PAID';
      const isRecalled = s.status === SessionMilestones.WAITER_REVISION_REQUIRED || (latestRev && latestRev.revisionStatus === 'RECALLED');
      const isIssued = (invoice !== null || (latestRev && latestRev.invoiceStatus === 'ISSUED')) && !isPaid;

      if (isPaid) settled++;
      else if (isRecalled) recalled++;
      else if (isIssued) awaitingPayment++;
      else needsReview++;
    });

    return { needsReview, recalled, awaitingPayment, settled };
  }

  updateContent(sessionUser = null) {
    if (!this.container) return;

    const kpi = this.getKPICounts();
    const primaryTenant = tenantModel.getPrimaryTenant() || {};
    const cashierName = sessionUser ? (sessionUser.employeeName || sessionUser.name || 'Cashier') : 'Cashier Desk';

    this.container.innerHTML = `
      <!-- TOP CASHIER HEADER COCKPIT -->
      <div style="background:var(--bg-surface-1); padding:16px 24px; border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
        <div>
          <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">
            ${primaryTenant.name || 'ANCHOR BISTRO'} • TRANSACTION-CONTROL DESK
          </div>
          <h2 style="font-size:1.6rem; margin:2px 0 0; color:var(--text-primary); font-weight:800; display:flex; align-items:center; gap:8px;">
            <span>💰</span> Cashier & Billing Workspace
          </h2>
        </div>
        <div style="display:flex; align-items:center; gap:16px;">
          <div style="font-size:0.85rem; color:var(--text-secondary);">
            Cashier: <strong>${cashierName}</strong> • <span class="badge badge-success">Shift Active</span>
          </div>
          <button id="btn-cashier-emergency-bill" class="btn-primary" style="padding:9px 14px;font-weight:800;">＋ Generate Bill (Emergency)</button>
        </div>
      </div>

      <!-- OPERATIONAL KPI METRICS STRIP -->
      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:12px; padding:12px 24px; background:var(--bg-surface-2); border-bottom:1px solid var(--border-subtle);">
        <div class="card kpi-card" data-subtab="needs_review" style="cursor:pointer; padding:10px 14px; background:var(--bg-surface-1); border-left:4px solid #ef4444; border-radius:6px;">
          <div style="font-size:0.7rem; font-weight:700; text-transform:uppercase; color:var(--text-muted);">🟠 NEEDS REVIEW</div>
          <div style="font-size:1.5rem; font-weight:800; color:#ef4444; margin-top:2px;">${kpi.needsReview}</div>
          <div style="font-size:0.75rem; color:var(--text-secondary); margin-top:2px;">Bills awaiting action</div>
        </div>
        <div class="card kpi-card" data-subtab="recalled" style="cursor:pointer; padding:10px 14px; background:var(--bg-surface-1); border-left:4px solid #f59e0b; border-radius:6px;">
          <div style="font-size:0.7rem; font-weight:700; text-transform:uppercase; color:var(--text-muted);">🟡 RECALLED</div>
          <div style="font-size:1.5rem; font-weight:800; color:#f59e0b; margin-top:2px;">${kpi.recalled}</div>
          <div style="font-size:0.75rem; color:var(--text-secondary); margin-top:2px;">Waiting for waiter resubmit</div>
        </div>
        <div class="card kpi-card" data-subtab="awaiting_payment" style="cursor:pointer; padding:10px 14px; background:var(--bg-surface-1); border-left:4px solid #3b82f6; border-radius:6px;">
          <div style="font-size:0.7rem; font-weight:700; text-transform:uppercase; color:var(--text-muted);">🔵 AWAITING PAYMENT</div>
          <div style="font-size:1.5rem; font-weight:800; color:#3b82f6; margin-top:2px;">${kpi.awaitingPayment}</div>
          <div style="font-size:0.75rem; color:var(--text-secondary); margin-top:2px;">Invoice issued, payment pending</div>
        </div>
        <div class="card kpi-card" data-subtab="settled" style="cursor:pointer; padding:10px 14px; background:var(--bg-surface-1); border-left:4px solid #10b981; border-radius:6px;">
          <div style="font-size:0.7rem; font-weight:700; text-transform:uppercase; color:var(--text-muted);">🟢 SETTLED</div>
          <div style="font-size:1.5rem; font-weight:800; color:#10b981; margin-top:2px;">${kpi.settled}</div>
          <div style="font-size:0.75rem; color:var(--text-secondary); margin-top:2px;">Completed transactions</div>
        </div>
      </div>

      <!-- CA FLAGGED DISCREPANCY NOTICE BANNER FOR CASHIER -->
      ${this.renderCaFlaggedNotice()}

      <!-- MAIN CONTENT BODY BASED ON ACTIVE TAB -->
      <div style="flex:1; display:flex; min-height:0; overflow:hidden;">
        ${this.renderMainTabContent()}
      </div>

      <div id="cashier-modal-mount"></div>
    `;

    this.bindEvents();
  }

  renderCaFlaggedNotice() {
    const flagged = accountingProjectionService.getFlaggedExceptions().filter(e => e.status === 'FLAGGED');
    if (flagged.length === 0) return '';

    return `
      <div style="background:rgba(239,68,68,0.15); border-bottom:1px solid #ef4444; padding:8px 24px; display:flex; justify-content:space-between; align-items:center; font-size:0.82rem;">
        <div style="display:flex; align-items:center; gap:8px; color:#ef4444; font-weight:700;">
          <span>🚩</span>
          <span>${flagged.length} Financial Discrepancy Flagged by CA (e.g. Invoice ${flagged[0].invoiceNumber} — Missing Payment ₹${Math.abs(flagged[0].difference).toFixed(2)})</span>
        </div>
        <button class="btn-primary btn-cashier-settle-flagged" data-exc-id="${flagged[0].id}" data-inv-number="${flagged[0].invoiceNumber}" data-sess-id="${flagged[0].sessionId}" data-diff="${flagged[0].difference}" style="padding:4px 10px; font-size:0.75rem; font-weight:800; background:#10b981; border:none; border-radius:4px; color:#fff; cursor:pointer;">
          💳 Record Settlement Now
        </button>
      </div>
    `;
  }

  renderMainTabContent() {
    if (this.activeMainTab === 'invoices') return this.renderInvoiceRegister();
    if (this.activeMainTab === 'payments') return this.renderPaymentsLedger();
    if (this.activeMainTab === 'reports') return this.renderCashierReports();
    if (this.activeMainTab === 'shift') return this.renderMyShiftView();

    // Default: 'inbox' (2-column layout)
    const filteredSessions = this.getFilteredSessions();
    if (!this.selectedSessionId && filteredSessions.length > 0) {
      this.selectedSessionId = filteredSessions[0].id;
    }

    return `
      <div style="display:grid; grid-template-columns:380px 1fr; width:100%; height:100%; overflow:hidden;">
        
        <!-- LEFT COLUMN: BILL INBOX WITH TABS -->
        <div style="background:var(--bg-surface-2); border-right:1px solid var(--border-subtle); display:flex; flex-direction:column; overflow-y:auto; padding:16px;">
          
          <!-- INBOX SUBTAB NAVIGATION -->
          <div style="display:flex; gap:4px; margin-bottom:12px; border-bottom:1px solid var(--border-subtle); padding-bottom:8px; flex-wrap:wrap;">
            <button class="btn-inbox-tab ${this.inboxSubTab === 'needs_review' ? 'active' : ''}" data-subtab="needs_review" style="padding:6px 8px; font-size:0.75rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.inboxSubTab === 'needs_review' ? '#ef4444' : 'transparent'}; color:${this.inboxSubTab === 'needs_review' ? '#fff' : 'var(--text-secondary)'}; border:none;">
              🟠 Review (${this.getKPICounts().needsReview})
            </button>
            <button class="btn-inbox-tab ${this.inboxSubTab === 'recalled' ? 'active' : ''}" data-subtab="recalled" style="padding:6px 8px; font-size:0.75rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.inboxSubTab === 'recalled' ? '#f59e0b' : 'transparent'}; color:${this.inboxSubTab === 'recalled' ? '#fff' : 'var(--text-secondary)'}; border:none;">
              🟡 Recalled (${this.getKPICounts().recalled})
            </button>
            <button class="btn-inbox-tab ${this.inboxSubTab === 'awaiting_payment' ? 'active' : ''}" data-subtab="awaiting_payment" style="padding:6px 8px; font-size:0.75rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.inboxSubTab === 'awaiting_payment' ? '#3b82f6' : 'transparent'}; color:${this.inboxSubTab === 'awaiting_payment' ? '#fff' : 'var(--text-secondary)'}; border:none;">
              🔵 Unpaid (${this.getKPICounts().awaitingPayment})
            </button>
            <button class="btn-inbox-tab ${this.inboxSubTab === 'settled' ? 'active' : ''}" data-subtab="settled" style="padding:6px 8px; font-size:0.75rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.inboxSubTab === 'settled' ? '#10b981' : 'transparent'}; color:${this.inboxSubTab === 'settled' ? '#000' : 'var(--text-secondary)'}; border:none;">
              🟢 Settled (${this.getKPICounts().settled})
            </button>
            <button class="btn-inbox-tab ${this.inboxSubTab === 'all' ? 'active' : ''}" data-subtab="all" style="padding:6px 8px; font-size:0.75rem; font-weight:700; border-radius:6px; cursor:pointer; background:${this.inboxSubTab === 'all' ? 'var(--accent-primary)' : 'transparent'}; color:${this.inboxSubTab === 'all' ? '#fff' : 'var(--text-secondary)'}; border:none;">
              📋 All
            </button>
          </div>

          ${filteredSessions.length > 0 ? `
            <div style="display:flex; flex-direction:column; gap:10px;">
              ${filteredSessions.map(s => {
                const revisions = billRevisionModel.getRevisionsForSession(s.id);
                const latestRev = revisions.length > 0 ? revisions[revisions.length - 1] : null;
                const invoice = invoiceModel.getInvoiceForSession(s.id);
                const sessionInvoices = typeof invoiceModel.getAllInvoicesForSession === 'function'
                  ? invoiceModel.getAllInvoicesForSession(s.id)
                  : (invoice ? [invoice] : []);
                const foodInvoice = sessionInvoices.find(row => String(row.billClass || row.bill_class || '').toUpperCase() === 'FOOD');
                const barInvoice = sessionInvoices.find(row => String(row.billClass || row.bill_class || '').toUpperCase() === 'BAR');
                const payments = paymentModel.getPaymentsForSession(s.id);
                const payment = payments[0] || null;
                const proj = sessionProjectionService.getSessionProjection(s.id);
                
                const isSelected = s.id === this.selectedSessionId;
                const isPaid = payment !== null || (latestRev && latestRev.paymentStatus === 'PAID') || s.status === SessionMilestones.PAYMENT_RECEIVED || s.billStatus === 'PAID';
                const isRecalled = s.status === SessionMilestones.WAITER_REVISION_REQUIRED || (latestRev && latestRev.revisionStatus === 'RECALLED');
                const isIssued = (invoice !== null || (latestRev && latestRev.invoiceStatus === 'ISSUED')) && !isPaid;
                
                let badgeHtml = `<span class="badge badge-danger">🔴 NEEDS REVIEW</span>`;
                if (isPaid) badgeHtml = `<span class="badge badge-success">🟢 SETTLED</span>`;
                else if (isRecalled) badgeHtml = `<span class="badge badge-warning">🟡 RECALLED</span>`;
                else if (isIssued) badgeHtml = `<span class="badge badge-info">🔵 INVOICED</span>`;

                const revisionBillTotal = Number(latestRev && (latestRev.grandTotalPayable ?? latestRev.grand_total_payable
                  ?? latestRev.grandTotal ?? latestRev.grand_total));
                const splitInvoiceTotal = foodInvoice && barInvoice
                  ? Number(foodInvoice.grandTotal ?? foodInvoice.grand_total ?? 0)
                    + Number(barInvoice.grandTotal ?? barInvoice.grand_total ?? 0)
                  : NaN;
                const invoiceSettlementTotal = Number(sessionInvoices.find(row =>
                  Number(row.settlementGrandTotalPayable ?? row.settlement_grand_total_payable) > 0
                  || Number(row.grandTotalPayable ?? row.grand_total_payable) > 0)?.settlementGrandTotalPayable
                  ?? sessionInvoices.find(row => Number(row.grandTotalPayable ?? row.grand_total_payable) > 0)?.grandTotalPayable);
                const sessionTotal = Number.isFinite(revisionBillTotal) && revisionBillTotal > 0
                  ? revisionBillTotal
                  : (Number.isFinite(splitInvoiceTotal) && splitInvoiceTotal > 0
                    ? splitInvoiceTotal
                    : (Number.isFinite(invoiceSettlementTotal) && invoiceSettlementTotal > 0
                      ? invoiceSettlementTotal
                      : Number(invoice && (invoice.combinedGrandTotal ?? invoice.grandTotal ?? invoice.grand_total)
                        || (proj ? proj.grandTotal : 0))));
                const totalDisplay = payment
                  ? payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
                  : (latestRev || sessionInvoices.length ? calculateCeilingRoundOff(sessionTotal).grandTotalPayable : sessionTotal);
                const revCount = revisions.length > 0 ? revisions.length : 1;
                const invoiceNumbers = sessionInvoices.map(row => row.invoiceNumber || row.invoice_number).filter(Boolean);
                const invNo = invoiceNumbers.length > 1 ? invoiceNumbers.join(' + ')
                  : (invoiceNumbers[0] || (latestRev ? latestRev.invoiceNumber : null));

                return `
                  <div class="card bill-inbox-card ${isSelected ? 'active-bill' : ''}" data-session-id="${s.id}" style="cursor:pointer; padding:12px 14px; border-radius:8px; border:2px solid ${isSelected ? 'var(--accent-primary)' : 'var(--border-subtle)'}; background:${isSelected ? 'var(--bg-surface-1)' : 'var(--bg-surface-2)'}; transition:all var(--transition-fast);">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                      <div style="font-size:1.1rem; font-weight:800; color:var(--text-primary);">${this.getCashierTableLabel(proj,s)}</div>
                      ${badgeHtml}
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.85rem; color:var(--text-secondary);">
                      <div>
                        <span>Rev ${revCount}</span> • Waiter: <strong>${proj ? proj.waiter.name : 'Staff'}</strong>
                      </div>
                      <div style="font-weight:800; font-size:1.05rem; color:var(--accent-primary);">
                        ₹${totalDisplay.toFixed(2)}
                      </div>
                    </div>
                    ${invNo ? `
                      <div style="font-size:0.75rem; color:var(--text-muted); margin-top:4px;">
                        Invoice: <strong>${invNo}</strong>
                      </div>
                    ` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          ` : `
            <div style="text-align:center; padding:30px 16px; color:var(--text-muted);">
              <div style="font-size:2rem; margin-bottom:8px;">🧾</div>
              <div style="font-size:0.95rem; font-weight:700; color:var(--text-primary);">No Bills in this Tab</div>
              <p style="font-size:0.8rem; margin-top:4px;">No transactions currently match the selected inbox filter.</p>
            </div>
          `}
        </div>

        <!-- RIGHT COLUMN: BILL INSPECTOR & REVISION PANEL -->
        <div style="display:flex; flex-direction:column; overflow-y:auto; padding:20px; background:var(--bg-surface-1);">
          ${this.selectedSessionId ? this.renderBillInspector(this.selectedSessionId) : `
            <div style="display:flex; align-items:center; justify-content:center; height:100%; color:var(--text-muted);">
              <div style="text-align:center;">
                <div style="font-size:3rem; margin-bottom:12px;">👈</div>
                <div style="font-size:1.1rem; font-weight:700; color:var(--text-primary);">Select a Bill from the Inbox</div>
                <p style="font-size:0.85rem; margin-top:4px;">Choose a table session on the left to review revisions, print tax invoice, or record payment.</p>
              </div>
            </div>
          `}
        </div>

      </div>
    `;
  }

  /**
   * Render the bill breakdown. When the tax engine supplied a fiscal split
   * (Food/GST vs Bar/VAT) we render each section with its OWN subtotal, tax
   * lines and section total, then ONE combined grand total - a single payment
   * settles both. This view only renders the engine's classification; it never
   * inspects taxCategoryCode/routing itself. Older revisions that predate
   * fiscalSections fall back to the flat itemized + tax strip layout.
   */
  _renderFiscalBillView(ctx = {}) {
    const {
      items = [], fiscalSections = [], grossSales = 0, discountsTotal = 0, discountRecords = [],
      taxableAmount = 0, taxLines = [], charges = [], cgst = 0, sgst = 0, serviceCharge = 0, grandTotal = 0
    } = ctx;
    const rounding = (ctx.grandTotalPayable != null && Number(ctx.grandTotalPayable) > 0 && ctx.billTotalBeforeRounding != null)
      ? {
          billTotalBeforeRounding: Number(ctx.billTotalBeforeRounding),
          roundOffAmount: Number(ctx.roundOffAmount || 0),
          grandTotalPayable: Number(ctx.grandTotalPayable)
        }
      : calculateCeilingRoundOff(grandTotal);

    const money = (v) => `₹${(Number(v) || 0).toFixed(2)}`;
    const row = (label, value, color = 'var(--text-secondary)', bold = false) => `
      <div style="display:flex; justify-content:space-between; color:${color};${bold ? ' font-weight:700;' : ''}">
        <span>${label}</span><strong>${value}</strong>
      </div>`;
    const head = `<thead><tr style="border-bottom:2px solid var(--border-subtle); text-align:left; color:var(--text-secondary); font-size:0.75rem;">
        <th style="padding:10px 16px;">Item</th>
        <th style="padding:10px 16px; text-align:center;">Qty</th>
        <th style="padding:10px 16px; text-align:right;">Unit</th>
        <th style="padding:10px 16px; text-align:right;">Amount</th>
      </tr></thead>`;
    const rows = (list) => (list || []).map(it => `
      <tr style="border-bottom:1px solid var(--border-subtle);">
        <td style="padding:10px 16px; font-weight:600;">${it.name || it.itemName || 'Item'}</td>
        <td style="padding:10px 16px; text-align:center;">${it.quantity || 0}</td>
        <td style="padding:10px 16px; text-align:right;">${money(it.price || 0)}</td>
        <td style="padding:10px 16px; text-align:right; font-weight:700;">${money(it.lineTotal || ((it.price || 0) * (it.quantity || 0)))}</td>
      </tr>`).join('');

    const sectionsWithData = (fiscalSections || []).filter(s => s && Array.isArray(s.items) && s.items.length);
    if (sectionsWithData.length) {
      const sectionCards = sectionsWithData.map(s => {
        const isBar = s.section === 'BAR';
        const accent = isBar ? 'var(--status-warning)' : 'var(--accent-primary)';
        const icon = isBar ? '🍸' : '🍽️';
        const taxStr = (s.taxLines || []).map(t => `${t.type} ${t.rate}%`).join(' + ') || 'No tax';
        return `
        <div class="card" style="padding:0; overflow:hidden; border:1px solid var(--border-subtle);">
          <div style="background:var(--bg-surface-2); padding:10px 16px; display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border-subtle);">
            <span style="font-size:0.82rem; font-weight:800; text-transform:uppercase; color:${accent};">${icon} ${s.label || (isBar ? 'Bar & Liquor' : 'Food')}</span>
            <span style="font-size:0.72rem; color:var(--text-muted); font-weight:700;">${taxStr}</span>
          </div>
          <table style="width:100%; border-collapse:collapse; font-size:0.85rem;">${head}<tbody>${rows(s.items)}</tbody></table>
          <div style="padding:12px 16px; background:var(--bg-surface-1); display:flex; flex-direction:column; gap:5px; font-size:0.82rem; border-top:1px solid var(--border-subtle);">
            ${row('Section Subtotal', money(s.subtotal))}
            ${s.discounts > 0 ? row('Discount', '-' + money(s.discounts), 'var(--status-warning)') : ''}
            ${row('Taxable Value', money(s.taxableAmount), 'var(--text-primary)', true)}
            ${(s.taxLines || []).map(t => row(`${t.type} (${t.rate}%)`, money(t.amount))).join('')}
            ${(s.charges || []).map(c => row(`${String(c.type || '').replace('_', ' ')} (${c.rate}%)`, money(c.amount))).join('')}
            ${row('Section Total', money(s.sectionTotal), accent, true)}
          </div>
        </div>`;
      }).join('');

      const billChargeRows = (charges || [])
        .filter(charge => String(charge.type || '').toUpperCase() === 'SERVICE_CHARGE' && Number(charge.amount) > 0)
        .map(charge => row(`Service Charge (${Number(charge.rate) || 0}%)`, money(charge.amount), 'var(--text-secondary)', true))
        .join('');
      return `
        ${sectionCards}
        ${billChargeRows ? `<div class="card" style="background:var(--bg-surface-2); padding:12px 16px; border:1px solid var(--border-subtle);"><div style="font-weight:800; margin-bottom:6px;">Bill-level charges</div>${billChargeRows}</div>` : ''}
        <div class="card" style="background:var(--bg-surface-2); padding:16px; border:1px solid var(--border-subtle);">
          <div style="display:flex; flex-direction:column; gap:4px; max-width:360px; margin-left:auto;">
            ${rounding.roundOffAmount > 0 ? `
              ${row('Bill Total (Before Rounding)', money(rounding.billTotalBeforeRounding), 'var(--text-secondary)')}
              ${row('Round Off (Ceiling)', '+' + money(rounding.roundOffAmount), 'var(--text-secondary)')}
            ` : ''}
            <div style="display:flex; justify-content:space-between; align-items:center;${rounding.roundOffAmount > 0 ? ' border-top:1px solid var(--border-subtle); padding-top:6px; margin-top:2px;' : ''}">
              <span style="font-size:1.25rem; font-weight:800; color:var(--accent-primary);">GRAND TOTAL PAYABLE</span>
              <span style="font-size:1.25rem; font-weight:800; color:var(--accent-primary);">${money(rounding.grandTotalPayable)}</span>
            </div>
          </div>
          <div style="max-width:360px; margin-left:auto; font-size:0.72rem; color:var(--text-muted); text-align:right; margin-top:6px;">
            Gross ${money(grossSales)}${discountsTotal > 0 ? ` − discounts ${money(discountsTotal)}` : ''} • One payment settles this bill
          </div>
        </div>`;
    }

    // Fallback: legacy flat layout for revisions without fiscalSections.
    return `
      <div class="card" style="padding:0; overflow:hidden; border:1px solid var(--border-subtle);">
        <div style="background:var(--bg-surface-2); padding:10px 16px; font-size:0.8rem; font-weight:700; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border-subtle);">Itemized Order Breakdown (${items.length} Items)</div>
        <table style="width:100%; border-collapse:collapse; font-size:0.85rem;">${head}<tbody>${rows(items)}</tbody></table>
      </div>
      <div class="card" style="background:var(--bg-surface-2); padding:16px; border:1px solid var(--border-subtle); font-size:0.9rem;">
        <div style="display:flex; flex-direction:column; gap:6px; max-width:360px; margin-left:auto;">
          ${row('Gross Sales Subtotal:', money(grossSales))}
          ${discountsTotal > 0 ? (row('Discounts Total:', '-' + money(discountsTotal), 'var(--status-warning)') + (discountRecords || []).map(d => `<div style="font-size:0.75rem; color:var(--text-muted); text-align:right; padding-left:12px;">• ${d.reason || d.discountType} (-₹${parseFloat(d.discountAmount).toFixed(2)})</div>`).join('')) : ''}
          ${row('Taxable Value:', money(taxableAmount), 'var(--text-primary)', true)}
          ${taxLines.length > 0 ? taxLines.map(t => row(`${t.type} (${t.rate}%):`, money(t.amount))).join('') : (row('CGST (2.5%):', money(cgst)) + row('SGST (2.5%):', money(sgst)))}
          ${charges.length > 0 ? charges.map(c => row(`${String(c.type || '').replace('_', ' ')} (${c.rate}%):`, money(c.amount))).join('') : (serviceCharge > 0 ? row('Service Charge (5%):', money(serviceCharge)) : '')}
          ${rounding.roundOffAmount > 0 ? (row('Bill Total (Before Rounding):', money(rounding.billTotalBeforeRounding)) + row('Round Off (Ceiling):', '+' + money(rounding.roundOffAmount))) : ''}
          <div style="display:flex; justify-content:space-between; color:var(--accent-primary); font-size:1.25rem; font-weight:800; border-top:2px solid var(--border-subtle); padding-top:8px; margin-top:4px;">
            <span>GRAND TOTAL PAYABLE:</span> <span>${money(rounding.grandTotalPayable)}</span>
          </div>
        </div>
      </div>`;
  }

  renderBillInspector(sessionId) {
    const proj = sessionProjectionService.getSessionProjection(sessionId);
    const revisions = billRevisionModel.getRevisionsForSession(sessionId);
    const latestRev = revisions.length > 0 ? revisions[revisions.length - 1] : null;
    const invoice = invoiceModel.getInvoiceForSession(sessionId);
    const payments = paymentModel.getPaymentsForSession(sessionId);
    const payment = payments[0] || null;
    const paidTotal = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const paymentMethods = [...new Set(payments.map(p => p.paymentMethod).filter(Boolean))].join(' + ');

    if (!proj && !latestRev && !invoice) {
      return `<div class="card" style="padding:20px;">Session details not found.</div>`;
    }

    const activeRev = (this.selectedRevisionIndex !== null && revisions[this.selectedRevisionIndex]) 
      ? revisions[this.selectedRevisionIndex] 
      : latestRev;

    const isPaid = payment !== null || (activeRev && activeRev.paymentStatus === 'PAID') || (proj && (proj.status === SessionMilestones.PAYMENT_RECEIVED || proj.billStatus === 'PAID'));
    const isRecalled = (proj && proj.status === SessionMilestones.WAITER_REVISION_REQUIRED) || (activeRev && activeRev.revisionStatus === 'RECALLED');
    const isIssued = (invoice !== null || (activeRev && activeRev.invoiceStatus === 'ISSUED'));
    const invoiceNo = invoice ? invoice.invoiceNumber : (activeRev ? activeRev.invoiceNumber : null);

    const items = activeRev ? activeRev.items : (proj ? proj.itemizedList : []);
    const grossSales = activeRev ? (activeRev.grossSales || activeRev.subtotal) : (proj ? proj.subtotal : 0);
    const discountsTotal = activeRev ? (activeRev.discountsTotal || activeRev.discounts || 0) : 0;
    const discountRecords = activeRev ? (activeRev.discountRecords || []) : [];
    // Resolve the service-charge choice and preview before reading any preview fields.
    // Keep these declarations ahead of taxableAmount/taxLines to avoid a TDZ ReferenceError.
    const storedServiceChargeChoice = this._serviceChargeChoices.has(sessionId)
      ? this._serviceChargeChoices.get(sessionId)
      : (activeRev && activeRev.billingSource === 'CASHIER'
        ? activeRev.serviceChargeApplied !== false
        : true); // Cashier revisions persist the explicit choice; otherwise default included.
    const serviceChargeLocked = Boolean(invoice || (activeRev && activeRev.invoiceStatus === 'ISSUED'));
    const taxPreview = activeRev && !serviceChargeLocked
      ? billRevisionModel.previewRevisionTax(activeRev, storedServiceChargeChoice)
      : null;

    const taxableAmount = taxPreview ? taxPreview.taxableAmount : (activeRev ? activeRev.taxableAmount : (grossSales - discountsTotal));
    const taxLines = taxPreview ? (taxPreview.taxLines || []) : (activeRev ? (activeRev.taxLines || []) : []);
    const charges = taxPreview ? (taxPreview.charges || []) : (activeRev ? (activeRev.charges || []) : []);
    const cgst = taxPreview ? taxPreview.cgstAmount : (activeRev ? activeRev.cgstAmount : (proj ? proj.cgstAmount : 0));
    const sgst = taxPreview ? taxPreview.sgstAmount : (activeRev ? activeRev.sgstAmount : (proj ? proj.sgstAmount : 0));
    const serviceChargeIncluded = serviceChargeLocked
      ? Number(invoice ? invoice.serviceChargeAmount : activeRev.serviceChargeAmount) > 0
      : storedServiceChargeChoice;
    const serviceCharge = taxPreview ? taxPreview.serviceChargeAmount : (activeRev ? activeRev.serviceChargeAmount : (proj ? (proj.serviceChargeAmount || 0) : 0));
    const grandTotal = taxPreview ? taxPreview.grandTotal : (activeRev ? activeRev.grandTotal : (proj ? proj.grandTotal : 0));
    // Authoritative Food(GST) vs Bar(VAT) split, computed by the tax engine and
    // snapshotted on the revision. The view only renders it - it never re-classifies.
    const fiscalSections = (activeRev && Array.isArray(activeRev.fiscalSections) && activeRev.fiscalSections.length)
      ? activeRev.fiscalSections
      : (proj && Array.isArray(proj.fiscalSections) ? proj.fiscalSections : []);

    return `
      <div style="display:flex; flex-direction:column; gap:16px; max-width:800px; margin:0 auto; width:100%;">
        
        <!-- INSPECTOR HEADER STRIP -->
        <div style="display:flex; justify-content:space-between; align-items:center; background:var(--bg-surface-2); padding:16px 20px; border-radius:8px; border:1px solid var(--border-subtle);">
          <div>
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">
              SESSION: ${sessionId} • WAITER: ${proj ? proj.waiter.name : (activeRev ? activeRev.waiterName : 'Staff')}
            </div>
            <h3 style="font-size:1.5rem; margin:2px 0 0; color:var(--text-primary); font-weight:800;">
              ${this.getCashierTableLabel(proj,activeRev)}
            </h3>
          </div>
          <div style="text-align:right;">
            ${invoiceNo ? `<div class="badge badge-info" style="font-size:0.9rem; font-weight:800; margin-bottom:4px;">📜 FY INVOICE: ${invoiceNo}</div><br/>` : ''}
            ${isPaid ? `<span class="badge badge-success" style="font-size:0.85rem; font-weight:800;">🟢 SETTLED</span>` : (isRecalled ? `<span class="badge badge-danger" style="font-size:0.85rem; font-weight:800;">🟡 RECALLED TO WAITER</span>` : (isIssued ? `<span class="badge badge-info" style="font-size:0.85rem; font-weight:800;">🔵 UNPAID (INVOICE ISSUED)</span>` : `<span class="badge badge-warning" style="font-size:0.85rem; font-weight:800;">🔴 PENDING CASHIER REVIEW</span>`))}
          </div>
        </div>

        <!-- REVISION SELECTOR & AUDIT TRIGGER TOOLBAR -->
        <div style="display:flex; justify-content:space-between; align-items:center; background:var(--bg-app); padding:10px 16px; border-radius:6px; border:1px solid var(--border-subtle); flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-size:0.85rem; font-weight:700; color:var(--text-secondary);">Financial Snapshot:</span>
            ${revisions.length > 0 ? `
              <select id="select-revision-version" class="input-field" style="padding:4px 10px; font-size:0.85rem; font-weight:700; width:auto; border-color:var(--accent-primary);">
                ${revisions.map((r, idx) => {
                  const revNo = r.revisionNumber ?? r.revision_number ?? (idx + 1);
                  const revStatus = r.revisionStatus ?? r.revision_status ?? 'GENERATED';
                  const revTotal = Number(r.grandTotal ?? r.grand_total ?? 0);
                  const revDate = new Date(r.createdAt || r.created_at || r.finalizedAt || r.finalized_at || '');
                  const revTime = Number.isFinite(revDate.getTime()) ? revDate.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '';
                  return `
                  <option value="${idx}" ${activeRev && activeRev.id === r.id ? 'selected' : ''}>
                    Revision ${revNo} (${revStatus}) - ₹${revTotal.toFixed(2)}${revTime ? ` [${revTime}]` : ''}
                  </option>`;
                }).join('')}
              </select>
            ` : `<span class="badge badge-info">Revision 1 (Draft)</span>`}
          </div>
          <button id="btn-view-session-audit" class="btn-secondary" style="padding:6px 12px; font-weight:700; font-size:0.8rem; color:var(--accent-primary); border-color:var(--accent-primary);">
            📋 View Session Audit Trail
          </button>
        </div>

        ${isRecalled ? `
          <div class="card" style="background:#f59e0b15; border:1px solid #f59e0b; padding:12px 16px; border-radius:6px; font-size:0.85rem; color:#f59e0b; font-weight:700;">
            🟡 Bill snapshot recalled to Waiter console for order adjustments.
          </div>
        ` : ''}

        ${isIssued && !isPaid ? `
          <div class="card" style="background:#3b82f615; border:1px solid #3b82f6; padding:12px 16px; border-radius:6px; font-size:0.85rem; color:#3b82f6; font-weight:700;">
            🔒 Official Tax Invoice <strong>${invoiceNo}</strong> has been ISSUED. Recall to Waiter is strictly locked per GST regulations.
          </div>
        ` : ''}

        ${payments.length ? (() => {
          const payDate = new Date(payment.receivedAt || payment.received_at || payment.createdAt || payment.created_at || '');
          const payTime = Number.isFinite(payDate.getTime()) ? payDate.toLocaleTimeString() : '';
          const payCashier = payment.receivedByName || payment.received_by_name || 'Cashier';
          return `
          <div class="card" style="background:#10b98115; border:1px solid #10b981; padding:12px 16px; border-radius:6px; font-size:0.85rem; color:#10b981; font-weight:700;">
            🟢 ${payments.length > 1 ? 'Split payment' : 'Payment'} of <strong>₹${paidTotal.toFixed(2)}</strong> settled via <strong>${paymentMethods}</strong> (Invoice ${payment.invoiceNumber}) by ${payCashier}${payTime ? ` on ${payTime}` : ''}.
            ${payments.length > 1 ? `<div style="margin-top:6px; font-weight:600;">${payments.map(p => `${p.paymentMethod}: ₹${Number(p.amount).toFixed(2)}${p.referenceNo ? ' · ' + p.referenceNo : ''}`).join(' | ')}</div>` : ''}
          </div>`;
        })() : ''}

        ${!isIssued && !isPaid && !isRecalled ? `
          <div class="card" style="padding:14px 16px; border:1px solid var(--border-subtle); background:var(--bg-surface-2); border-radius:8px; display:flex; flex-direction:column; gap:10px;">
            <div>
              <div style="font-weight:800; font-size:0.95rem;">Cashier Discount (Optional)</div>
              <div style="font-size:0.78rem; color:var(--text-muted);">Calculated on original combined pre-tax Food + Bar value. Waiter discounts remain separate.</div>
            </div>
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
              <label style="font-size:0.82rem; font-weight:700;">Discount %</label>
              <input id="cashier-discount-percent" type="number" min="0" max="100" step="0.01" inputmode="decimal" placeholder="0" value="${(discountRecords.find(d => d.discountType === 'CASHIER_PERCENTAGE') || {}).discountPercent || ''}" style="width:100px; padding:8px; border:1px solid var(--border-subtle); border-radius:6px; background:var(--bg-app); color:var(--text-primary);" />
              <input id="cashier-discount-note" type="text" maxlength="160" placeholder="Reason / note (optional)" value="${(discountRecords.find(d => d.discountType === 'CASHIER_PERCENTAGE') || {}).reason || ''}" style="flex:1; min-width:180px; padding:8px; border:1px solid var(--border-subtle); border-radius:6px; background:var(--bg-app); color:var(--text-primary);" />
              <button id="btn-apply-cashier-discount" class="btn-secondary" style="padding:8px 12px; font-weight:800;">Apply Discount</button>
            </div>
          </div>
          <div class="card" style="display:flex; justify-content:space-between; align-items:center; gap:14px; padding:14px 16px; border:1px solid var(--accent-primary); background:var(--bg-surface-2); border-radius:8px;">
            <div>
              <div style="font-weight:800; font-size:0.95rem;">Service Charge (5%)</div>
              <div style="font-size:0.78rem; color:var(--text-muted);">Included by default. Waive here if the customer requests it, before generating the invoice.</div>
            </div>
            <label style="display:flex; align-items:center; gap:8px; white-space:nowrap; font-size:0.85rem; font-weight:800; cursor:pointer;">
              <input id="toggle-review-service-charge" type="checkbox" ${serviceChargeIncluded ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--accent-primary);" />
              Include
            </label>
          </div>` : ''}
        <!-- ITEMIZED / FISCAL BREAKDOWN (engine-driven Food vs Bar split) -->
        ${this._renderFiscalBillView({ items, fiscalSections: taxPreview && taxPreview.fiscalSections ? taxPreview.fiscalSections : fiscalSections, grossSales, discountsTotal, discountRecords, taxableAmount, taxLines, charges, cgst, sgst, serviceCharge, grandTotal })}

        <!-- STATE-AWARE ACTION BAR WITH STRICT RECALL GATE -->
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; border-top:1px solid var(--border-subtle); padding-top:16px;">
          ${isPaid ? `
            <div style="display:flex; justify-content:space-between; width:100%; align-items:center;">
              <div style="display:flex;align-items:center;gap:6px;">
                <button id="btn-cashier-print" class="btn-secondary" style="padding:10px 18px; font-weight:700;">🖨️ Print Tax Invoice Again</button>
                <button id="btn-cashier-print-browser" class="btn-secondary" title="Print Tax Invoice using browser" aria-label="Browser print tax invoice" style="padding:9px 11px;">🌐</button>
              </div>
              <button disabled class="btn-secondary" style="padding:10px 20px; font-weight:800; opacity:0.9; background:#10b98122; color:#10b981; border:1px solid #10b981;">
                ✅ PAYMENT SETTLED
              </button>
            </div>
          ` : (isIssued ? `
            <div style="display:flex; justify-content:space-between; width:100%; align-items:center;">
              <div style="display:flex;align-items:center;gap:6px;">
                <button id="btn-cashier-print" class="btn-secondary" style="padding:10px 18px; font-weight:700;">🖨️ Print Tax Invoice (${invoiceNo})</button>
                <button id="btn-cashier-print-browser" class="btn-secondary" title="Print Tax Invoice using browser" aria-label="Browser print tax invoice" style="padding:9px 11px;">🌐</button>
              </div>
              <button id="btn-cashier-mark-paid" class="btn-primary" style="padding:10px 20px; font-weight:800; background:var(--status-success); color:#000;">
                💳 Record Payment →
              </button>
            </div>
          ` : (isRecalled ? `
            <div style="display:flex; justify-content:center; width:100%;">
              <button disabled class="btn-secondary" style="padding:10px 20px; font-weight:800; opacity:0.8; background:#f59e0b22; color:#f59e0b; border:1px solid #f59e0b;">
                ⏳ Waiting for Waiter to Resubmit Revision
              </button>
            </div>
          ` : `
            <div style="display:flex;gap:8px;align-items:center;">
              <button id="btn-cashier-edit-bill" class="btn-secondary" style="padding:10px 14px;font-weight:700;">✎ Edit Bill</button>
              <button id="btn-cashier-recall" class="btn-secondary" style="padding:10px 16px; font-weight:700; color:var(--status-warning); border-color:var(--status-warning);">
                ↩ Recall to Waiter
              </button>
            </div>
            <div style="display:flex; gap:10px;">
              <div style="display:flex;align-items:center;gap:6px;">
                <button id="btn-cashier-print" class="btn-secondary" style="padding:10px 16px; font-weight:700;">🖨️ Print Customer Copy</button>
                <button id="btn-cashier-print-browser" class="btn-secondary" title="Print Customer Copy using browser" aria-label="Browser print customer copy" style="padding:9px 11px;">🌐</button>
              </div>
              <button id="btn-cashier-issue-inv" class="btn-primary" style="padding:10px 16px; font-weight:800; background:var(--accent-primary); color:#fff;">
                📜 Generate Invoice
              </button>
            </div>
          `))}
        </div>

      </div>
    `;
  }

  // --- ACCOUNTING MODULE VIEWS ---

  getBillFiscalInvoiceStatus(revision, invoices = []) {
    const documents = Array.isArray(invoices) ? invoices.filter(Boolean) : [];
    const normalizeClass = value => {
      const key = String(value || '').trim().toUpperCase();
      if (key === 'FOOD') return 'FOOD';
      if (key === 'BAR' || key === 'LIQUOR') return 'BAR';
      return null;
    };
    let sections = Array.isArray(revision && revision.fiscalSections) ? revision.fiscalSections : [];
    if (!sections.length) {
      const invoiceWithSections = documents.find(invoice => Array.isArray(invoice.fiscalSections) && invoice.fiscalSections.length);
      sections = invoiceWithSections ? invoiceWithSections.fiscalSections : [];
    }
    let expectedClasses = Array.from(new Set(sections
      .filter(section => section && Array.isArray(section.items) && section.items.length > 0)
      .map(section => normalizeClass(section.section)).filter(Boolean)));
    if (!expectedClasses.length) {
      const sourceItems = Array.isArray(revision && revision.items) && revision.items.length
        ? revision.items
        : (documents.find(invoice => Array.isArray(invoice.items) && invoice.items.length) || {}).items || [];
      const itemClasses = sourceItems.map(item => {
        const fiscal = String(item && (item.fiscalClassification || item.taxCategoryCode || item.taxRuleCode) || '').toUpperCase();
        if (/BAR|LIQUOR|EXCISE|VAT/.test(fiscal)) return 'BAR';
        if (/FOOD|GST/.test(fiscal)) return 'FOOD';
        if (item && typeof item.isLiquor === 'boolean') return item.isLiquor ? 'BAR' : 'FOOD';
        return null;
      });
      if (itemClasses.length && itemClasses.every(Boolean)) expectedClasses = Array.from(new Set(itemClasses));
    }
    expectedClasses = ['FOOD', 'BAR'].filter(value => expectedClasses.includes(value));
    const known = expectedClasses.length > 0;
    const byClass = { FOOD: null, BAR: null };
    const explicitClasses = documents.map(invoice => normalizeClass(invoice.billClass));
    documents.forEach((invoice, index) => {
      const invoiceClass = explicitClasses[index];
      if (invoiceClass && !byClass[invoiceClass]) byClass[invoiceClass] = invoice;
    });
    // Legacy single-document invoices have no billClass; infer only from one authoritative fiscal section.
    if (known && expectedClasses.length === 1 && documents.length === 1 && !explicitClasses[0]) {
      byClass[expectedClasses[0]] = documents[0];
    }
    const actualClasses = ['FOOD', 'BAR'].filter(value => byClass[value]);
    const missingClasses = known ? expectedClasses.filter(value => !byClass[value]) : [];
    const unexpectedClasses = explicitClasses.filter(value => value && !expectedClasses.includes(value));
    const duplicateClasses = explicitClasses.filter(Boolean).length > new Set(explicitClasses.filter(Boolean)).size;
    const complete = known && missingClasses.length === 0 && unexpectedClasses.length === 0
      && !duplicateClasses && documents.length === expectedClasses.length;
    const classLabel = value => value === 'BAR' ? 'Bar' : 'Food';
    let label = 'Unverified · fiscal breakdown unavailable';
    if (known && complete) label = 'Complete · ' + documents.length + '/' + expectedClasses.length + ' invoice' + (expectedClasses.length === 1 ? '' : 's');
    else if (known && missingClasses.length) label = 'Missing ' + missingClasses.map(classLabel).join(' + ') + ' · ' + actualClasses.length + '/' + expectedClasses.length;
    else if (known) label = 'Mismatch · verify invoice types';
    return { known, expectedClasses, actualClasses, missingClasses, unexpectedClasses, complete, label,
      foodInvoice: byClass.FOOD, barInvoice: byClass.BAR };
  }

  renderInvoiceRegister() {
    const tenant=tenantModel.getPrimaryTenant()||{},tenantId=tenant.tenantId||'tenant_h0qc7wf';
    const allInvoices=invoiceModel.getAllInvoices(tenantId).filter(isRestaurantInvoice);
    const dateInvoices=this.filterViewRecords(allInvoices,'invoices','issuedAt');
    const q=String(this.viewSearchQueries.invoices||'').toLowerCase();
    const invoices=dateInvoices.filter(i=>!q||[i.invoiceNumber,i.billNumber,i.tableNumber,i.cashierName,i.billClass].some(v=>String(v??'').toLowerCase().includes(q)));
    const revisions=(offlineStore.getCollection('bill_revisions')||[]).filter(r=>(r.tenantId||r.tenant_id)===tenantId);
    const revisionMap=new Map();
    revisions.forEach(rev=>{const sid=rev.sessionId||rev.session_id;if(!sid)return;const current=revisionMap.get(sid);if(!current||Number(rev.revisionNumber||rev.revision_number||0)>=Number(current.revisionNumber||current.revision_number||0))revisionMap.set(sid,rev);});
    const allBySession=new Map();
    allInvoices.forEach(inv=>{const sid=inv.sessionId||inv.session_id;if(!sid)return;if(!allBySession.has(sid))allBySession.set(sid,[]);allBySession.get(sid).push(inv);});
    const fiscalStatusBySession=new Map();
    allBySession.forEach((docs,sid)=>fiscalStatusBySession.set(sid,this.getBillFiscalInvoiceStatus(revisionMap.get(sid),docs)));
    const invoiceClass=inv=>{
      const explicit=String(inv.billClass||'').toUpperCase();
      if(explicit==='FOOD'||explicit==='BAR')return explicit;
      const status=fiscalStatusBySession.get(inv.sessionId||inv.session_id);
      return status&&status.expectedClasses.length===1?status.expectedClasses[0]:null;
    };
    const money=n=>'₹'+Number(n||0).toFixed(2), esc=v=>String(v??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const foodInvoices=dateInvoices.filter(i=>invoiceClass(i)==='FOOD');
    const barInvoices=dateInvoices.filter(i=>invoiceClass(i)==='BAR');
    const unclassifiedInvoices=dateInvoices.filter(i=>!invoiceClass(i));
    const totalInvoiced=dateInvoices.reduce((sum,i)=>sum+Number(i.grandTotal||i.grand_total||0),0);
    const metric=(label,value,detail)=>'<div class="card" style="padding:13px;background:var(--bg-surface-2);"><div style="font-size:.68rem;color:var(--text-muted);font-weight:800;">'+label+'</div><div style="font-size:1.25rem;font-weight:850;margin-top:4px;">'+value+'</div><div style="font-size:.72rem;color:var(--text-secondary);">'+detail+'</div></div>';
    return '<div style="display:flex;flex-direction:column;width:100%;padding:22px;overflow:auto;gap:18px;">'+
      '<div><h3 style="font-size:1.4rem;margin:0;font-weight:850;letter-spacing:-.02em;">🧾 Invoice Register</h3><p style="color:var(--text-muted);font-size:.82rem;margin:3px 0 0;">One row per official fiscal invoice. Food and Liquor documents remain separate and link to the same customer bill.</p></div>'+
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">'+this.renderDateFilterBar('invoices')+
        '<input id="input-search-invoices" class="input-field" placeholder="Search invoice, bill, table or cashier…" value="'+esc(this.viewSearchQueries.invoices)+'" style="width:230px;padding:8px 10px;"></div>'+
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:9px;">'+
        metric('TOTAL INVOICES',dateInvoices.length,'Fiscal documents')+
        metric('FOOD INVOICES',foodInvoices.length,money(foodInvoices.reduce((n,i)=>n+Number(i.grandTotal||i.grand_total||0),0)))+
        metric('BAR INVOICES',barInvoices.length,money(barInvoices.reduce((n,i)=>n+Number(i.grandTotal||i.grand_total||0),0)))+
        metric('TOTAL INVOICED',money(totalInvoiced),'Food + Bar document totals')+
        (unclassifiedInvoices.length?metric('UNCLASSIFIED',unclassifiedInvoices.length,'Fiscal source needs review'):'')+
      '</div>'+
      '<div class="card" style="padding:0;overflow:auto;border:1px solid var(--border-subtle);"><table style="width:100%;border-collapse:collapse;font-size:.82rem;min-width:1100px;">'+
      '<thead><tr style="background:var(--bg-surface-2);text-align:left;color:var(--text-secondary);"><th style="padding:11px;"><input type="checkbox" class="select-all-rows" data-select-view="invoices" aria-label="Select all invoices"></th><th style="padding:11px;">Invoice Number</th><th>Type</th><th>FY</th><th>Table</th><th>Bill</th><th style="text-align:right;">Taxable Value</th><th style="text-align:right;">Grand Total</th><th>Cashier</th><th>Invoice Issued At</th><th>Actions</th></tr></thead><tbody>'+
      (invoices.map(i=>{
        const cls=invoiceClass(i),key=String(i.id||i.invoiceNumber||i.invoice_number||'');
        const correctionButtons=invoiceCorrectionDocumentModel.getForSession(i.sessionId||i.session_id,tenantId).length?'<button class="btn-secondary btn-print-invoice-correction" data-session-id="'+esc(i.sessionId||i.session_id)+'" style="padding:5px 7px;">Correction note</button>':'';
        return '<tr style="border-top:1px solid var(--border-subtle);transition:background .15s;"><td style="padding:10px;"><input type="checkbox" class="select-report-row" data-select-view="invoices" data-row-key="'+esc(key)+'" '+(this.selectedReportRows.invoices.has(key)?'checked':'')+'></td>'+
          '<td style="padding:10px;font-weight:800;color:var(--accent-primary);">'+esc(i.invoiceNumber||i.invoice_number)+'</td><td>'+(cls==='BAR'?'Liquor':cls==='FOOD'?'Food':'Unclassified')+'</td><td>'+esc(i.financialYear||'—')+'</td><td>'+esc(this.getCashierTableLabel(i))+'</td><td>'+esc(i.billNumber||'—')+'</td>'+
          '<td style="text-align:right;">'+money(i.taxableAmount)+'</td><td style="text-align:right;font-weight:800;">'+money(i.grandTotal)+'</td><td>'+esc(i.cashierName||'—')+'</td>'+
          '<td>'+esc((i.issuedAt||i.issued_at||i.createdAt||i.created_at)?new Date(i.issuedAt||i.issued_at||i.createdAt||i.created_at).toLocaleString():'—')+'</td>'+
          '<td><button class="btn-secondary btn-view-customer-copy" data-session-id="'+esc(i.sessionId||i.session_id)+'" style="padding:5px 7px;">Bill</button> <button class="btn-secondary btn-reprint-invoice" data-session-id="'+esc(i.sessionId||i.session_id)+'" data-invoice-id="'+esc(i.id)+'" style="padding:5px 7px;">Invoice</button> <button class="btn-secondary btn-open-invoice-correction" data-session-id="'+esc(i.sessionId||i.session_id)+'" style="padding:5px 7px;color:var(--status-warning);">Correct</button> '+correctionButtons+'</td></tr>';
      }).join('')||'<tr><td colspan="11" style="padding:22px;text-align:center;color:var(--text-muted);">No invoices for this period.</td></tr>')+
      '</tbody></table></div></div>';
  }

  printInvoiceCorrectionDocuments(sessionId) {
    const tenant = tenantModel.getPrimaryTenant() || {};
    const tenantId = tenant.tenantId || 'tenant_h0qc7wf';
    const documents = invoiceCorrectionDocumentModel.getForSession(sessionId, tenantId);
    if (!documents.length) {
      alert('No correction documents are available for this invoice.');
      return;
    }
    const bodyHtml = documents.map(doc => invoiceCorrectionDocumentModel.buildPrintHtml(doc))
      .join('<div style="page-break-after:always;"></div>');
    printHtmlDocument({ title: 'Invoice Correction Documents', bodyHtml })
      .catch(error => alert(error.message || 'Unable to print correction documents.'));
  }

  async openInvoiceCorrectionModal(sessionId) {
    const tenant = tenantModel.getPrimaryTenant() || {};
    const tenantId = tenant.tenantId || 'tenant_h0qc7wf';
    const invoices = invoiceModel.getAllInvoicesForSession(sessionId, tenantId);
    const revisionRows = billRevisionModel.getRevisionsForSession(sessionId, tenantId);
    const revision = revisionRows[revisionRows.length - 1] || null;
    const originalPayments = paymentModel.getPaymentsForSession(sessionId, tenantId)
      .filter(row => !(row.correctionId || row.correction_id) && Number(row.amount) > 0);
    if (!invoices.length || !revision || !Array.isArray(revision.items) || !revision.items.length) {
      alert('Cannot correct this invoice: the original invoice lines or bill snapshot are unavailable.');
      return;
    }
    const existingCorrection = invoiceCorrectionModel.getForSession(sessionId, tenantId)[0] || null;
    if (existingCorrection) {
      const user = this.authEngine ? this.authEngine.getCurrentSession() : null;
      const actorId = user && (user.employeeId || user.id);
      const actorName = user && (user.employeeName || user.name);
      if (!actorId || !actorName) {
        alert('An existing correction was found, but a signed-in cashier is required to resume its cloud reconciliation.');
        return;
      }
      try {
        await invoiceCorrectionModel.syncToCloudAndConfirm(existingCorrection);
        const actualPaidAmount = Number(existingCorrection.actualPaidAmount || 0);
        const paymentMethod = String(existingCorrection.paymentMethod || '').toUpperCase();
        if (actualPaidAmount > 0 && !['CASH', 'UPI', 'CARD'].includes(paymentMethod)) {
          throw new Error('The saved replacement tender is missing or unsupported. Manual reconciliation is required.');
        }
        await paymentModel.recordCorrectionSettlementAndSync({
          correctionId: existingCorrection.id,
          sessionId,
          invoiceNumber: (existingCorrection.invoiceNumbers || []).join(','),
          originalPayments,
          actualEntries: actualPaidAmount > 0 ? [{ paymentMethod, amount: actualPaidAmount }] : [],
          receivedBy: actorId,
          receivedByName: actorName,
          tenantId,
          reason: existingCorrection.reason
        });
        sessionModel.updateSession(sessionId, {
          correctedBillTotal: existingCorrection.correctedGrandTotal,
          amountCollected: actualPaidAmount,
          correctionId: existingCorrection.id,
          billStatus: existingCorrection.settlementStatus === 'BALANCE_DUE' ? 'PARTIAL' : 'PAID',
          paymentStatus: existingCorrection.settlementStatus
        });
        alert('An existing invoice correction was found. Its correction, payment and till records have now been synchronized. No second correction was created.');
        this.updateContent(user);
      } catch (error) {
        alert('The existing correction is not fully synchronized yet: ' + (error.message || 'Cloud reconciliation pending') + '. No second correction was created. Retry this action after restoring connectivity or opening the cashier register.');
      }
      return;
    }
    if (!originalPayments.length) {
      alert('No original settled payment was found. Use the normal payment flow for unpaid invoices.');
      return;
    }
    const originalPaymentMethods = Array.from(new Set(originalPayments.map(row =>
      String(row.paymentMethod || row.payment_method || '').toUpperCase()
    ).filter(Boolean)));
    const hasUnknownOriginalTender = originalPayments.some(row =>
      !['CASH', 'UPI', 'CARD'].includes(String(row.paymentMethod || row.payment_method || '').toUpperCase())
    );
    if (hasUnknownOriginalTender) {
      alert('At least one original payment has an unknown or unsupported tender type. No correction was recorded; use manual reconciliation.');
      return;
    }
    if (originalPaymentMethods.length > 1) {
      alert('This bill was settled using multiple payment methods. The correction workflow currently supports one replacement tender only. No correction was recorded; use manual reconciliation for this split-tender bill.');
      return;
    }
    if (!originalPaymentMethods.length) {
      alert('The original payment method is unavailable. No correction was recorded; use manual reconciliation so the tender is not guessed.');
      return;
    }
    const defaultCorrectionPaymentMethod = originalPaymentMethods[0];
    const originalPaidTotal = originalPayments.reduce((sum, row) => sum + Number(row.amount || 0), 0);
    const invoiceTotal = Number(invoices[0].combinedGrandTotal)
      || invoices.reduce((sum, invoice) => sum + Number(invoice.grandTotal || 0), 0);
    const items = revision.items.map(item => ({ ...item }));
    const esc = value => String(value ?? '').replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));
    const money = value => '₹' + Number(value || 0).toFixed(2);
    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.68);display:flex;align-items:center;justify-content:center;padding:18px;';
    modal.innerHTML = `
      <div class="card" style="width:min(760px,96vw);max-height:92vh;overflow:auto;padding:22px;background:var(--bg-surface-1);">
        <div style="display:flex;justify-content:space-between;gap:12px;align-items:center;">
          <div><h3 style="margin:0;font-size:1.2rem;">Correct Issued Invoice</h3><p style="margin:4px 0;color:var(--text-muted);font-size:.8rem;">Original invoice remains unchanged. A correction and payment audit trail will be appended.</p></div>
          <button type="button" id="btn-close-invoice-correction" class="btn-secondary">Close</button>
        </div>
        <div style="padding:10px;background:var(--bg-surface-2);border-radius:8px;margin:12px 0;font-size:.82rem;">
          <strong>Original invoice(s):</strong> ${invoices.map(inv => esc(inv.invoiceNumber)).join(' · ')}<br/>
          <strong>Original billed total:</strong> ${money(invoiceTotal)}<br/>
          <strong>Previously recorded payment:</strong> ${money(originalPayments.reduce((sum,row)=>sum+Number(row.amount||0),0))}
        </div>
        <label style="font-weight:800;font-size:.82rem;">Corrected item prices</label>
        <div style="display:grid;grid-template-columns:minmax(0,1fr) 100px 130px;gap:8px;padding:8px 0;font-size:.75rem;color:var(--text-muted);"><span>Item</span><span>Qty</span><span>Correct unit price</span></div>
        <div id="invoice-correction-lines">
          ${items.map((item,index)=>`<div style="display:grid;grid-template-columns:minmax(0,1fr) 100px 130px;gap:8px;align-items:center;padding:7px 0;border-top:1px solid var(--border-subtle);">
            <div style="font-size:.82rem;font-weight:700;">${esc(item.name||item.itemName||'Item')}<div style="font-size:.7rem;color:var(--text-muted);">Original ${money(item.price||item.unitPrice)} / unit</div></div>
            <div style="font-size:.82rem;text-align:center;">${Number(item.quantity||item.qty||1)}</div>
            <input class="input-field correction-unit-price" data-index="${index}" type="number" min="0" step="0.01" value="${Number(item.price||item.unitPrice||0)}" style="width:100%;padding:8px;" />
          </div>`).join('')}
        </div>
        <label style="display:block;font-size:.82rem;font-weight:800;margin-top:12px;">Reason (mandatory)</label>
        <textarea id="invoice-correction-reason" class="input-field" rows="2" maxlength="500" placeholder="e.g. Incorrect item price entered by cashier" style="width:100%;padding:9px;"></textarea>
        <label style="display:block;font-size:.82rem;font-weight:800;margin-top:12px;">Recipient name (required for correction document)</label>
        <input id="invoice-correction-recipient-name" class="input-field" type="text" maxlength="120" value="" placeholder="Customer / registered recipient name" style="width:100%;padding:9px;" />
        <label style="display:block;font-size:.82rem;font-weight:800;margin-top:8px;">Recipient address (required if unregistered)</label>
        <input id="invoice-correction-recipient-address" class="input-field" type="text" maxlength="250" value="" placeholder="Customer address" style="width:100%;padding:9px;" />
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;">
          <input id="invoice-correction-recipient-gstin" class="input-field" type="text" maxlength="15" placeholder="Recipient GSTIN (if registered)" style="width:100%;padding:9px;" />
          <input id="invoice-correction-recipient-state" class="input-field" type="text" maxlength="80" placeholder="Recipient State" style="width:100%;padding:9px;" />
          <input id="invoice-correction-recipient-state-code" class="input-field" type="text" maxlength="2" placeholder="State code (e.g. 27)" style="width:100%;padding:9px;" />
        </div>
        <label style="display:flex;gap:8px;align-items:flex-start;font-size:.78rem;margin-top:10px;"><input id="invoice-correction-tax-incidence" type="checkbox" /> I confirm the GST on the excess amount was not passed on to the customer (for Section 34 output-tax adjustment eligibility).</label>
        <label style="display:block;font-size:.82rem;font-weight:800;margin-top:12px;">Authorised signatory name (required on fiscal documents)</label>
        <input id="invoice-correction-authorised-signatory" class="input-field" type="text" maxlength="120" placeholder="Name of authorised supplier representative" style="width:100%;padding:9px;" />
        <label style="display:block;font-size:.82rem;font-weight:800;margin-top:12px;">Actual amount received (₹)</label>
        <input id="invoice-correction-actual-paid" class="input-field" type="number" min="0" step="0.01" value="${originalPaidTotal.toFixed(2)}" style="width:100%;padding:9px;" />
        <label style="display:block;font-size:.82rem;font-weight:800;margin-top:12px;">Actual tender method</label>
        <select id="invoice-correction-method" class="input-field" style="width:100%;padding:9px;"><option value="CASH" ${defaultCorrectionPaymentMethod==='CASH'?'selected':''}>Cash</option><option value="UPI" ${defaultCorrectionPaymentMethod==='UPI'?'selected':''}>UPI</option><option value="CARD" ${defaultCorrectionPaymentMethod==='CARD'?'selected':''}>Card</option></select>
        <div id="invoice-correction-preview" style="margin-top:12px;padding:12px;background:var(--bg-surface-2);border-radius:8px;font-size:.82rem;">Update a price and select Preview to calculate corrected GST / VAT.</div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px;">
          <button type="button" id="btn-preview-invoice-correction" class="btn-secondary">Preview correction</button>
          <button type="button" id="btn-submit-invoice-correction" class="btn-primary" disabled>Record correction</button>
        </div>
        <p style="font-size:.7rem;color:var(--text-muted);margin:10px 0 0;">Recording issues separate Food GST and Bar Maharashtra VAT correction documents. GST output-tax reduction is not automatically posted to a return; Section 34 conditions still apply.</p>
      </div>`;
    const mount = this.container.querySelector('#cashier-modal-mount');
    if (!mount) return;
    mount.appendChild(modal);
    const close = () => modal.remove();
    modal.querySelector('#btn-close-invoice-correction').addEventListener('click', close);
    let preview = null;
    const getChanges = () => items.map((item,index) => ({
      itemIndex: index,
      itemId: item.itemId || item.itemCode || item.id || null,
      itemName: item.name || item.itemName || 'Item',
      quantity: Number(item.quantity || item.qty || 1),
      originalUnitPrice: Number(item.price || item.unitPrice || 0),
      correctedUnitPrice: Number(modal.querySelector('.correction-unit-price[data-index="'+index+'"]').value),
      taxCategoryCode: item.taxCategoryCode || null,
      fiscalClass: item.fiscalClassification || item.fiscalClass || (String(item.taxType || '').toUpperCase() === 'LIQUOR_VAT' || /ALCOHOL|LIQUOR|BEER|WINE|SPIRIT/.test(String(item.taxCategoryCode || '').toUpperCase()) ? 'BAR' : 'FOOD')
    })).filter(line => Math.abs(line.originalUnitPrice-line.correctedUnitPrice) > 0.0001);
    modal.querySelector('#btn-preview-invoice-correction').addEventListener('click', () => {
      try {
        const changes = getChanges();
        if (!changes.length) throw new Error('Change at least one item price.');
        preview = invoiceCorrectionModel.previewCorrection({
          items, priceChanges: changes, discountRecords: revision.discountRecords || [],
          tenantId, config: invoices[0].taxConfigurationSnapshot || null,
          includeServiceCharge: Number(revision.serviceChargeAmount || 0) > 0
        });
        const actual = Number(modal.querySelector('#invoice-correction-actual-paid').value);
        if (!Number.isFinite(actual) || actual < 0) throw new Error('Enter the actual amount received.');
        preview.priceChanges = changes.map(change => ({ ...change }));
        preview.actualPaidAmount = actual;
        const delta = preview.correctedGrandTotal - actual;
        modal.querySelector('#invoice-correction-preview').innerHTML =
          '<strong>Corrected bill:</strong> '+money(preview.correctedGrandTotal)+'<br/>'+
          '<strong>Original recorded bill:</strong> '+money(invoiceTotal)+'<br/>'+
          '<strong>Taxable adjustment:</strong> '+money(preview.taxableDelta)+' · <strong>Tax adjustment:</strong> '+money(preview.taxDelta)+'<br/>'+
          '<strong>Settlement:</strong> '+(Math.abs(delta)<=.01?'Matched':delta>0?'Balance due '+money(delta):'Customer credit due '+money(-delta))+
          '<div style="color:var(--status-warning);margin-top:7px;">Check original invoice total against tax preview: '+money(preview.originalGrandTotal)+'.</div>';
        modal.querySelector('#btn-submit-invoice-correction').disabled = false;
      } catch (error) {
        preview = null;
        modal.querySelector('#btn-submit-invoice-correction').disabled = true;
        alert(error.message || 'Unable to preview invoice correction.');
      }
    });
    let correctionSubmitting = false;
    let correctionOperationId = null;
    let correctionRecordId = null;
    modal.querySelector('#btn-submit-invoice-correction').addEventListener('click', async () => {
      if (correctionSubmitting) return;
      correctionSubmitting = true;
      const submitButton = modal.querySelector('#btn-submit-invoice-correction');
      submitButton.disabled = true;
      submitButton.textContent = 'Recording…';
      try {
        if (!preview) throw new Error('Preview the correction before recording it.');
        const reason = modal.querySelector('#invoice-correction-reason').value.trim();
        if (!reason) throw new Error('A correction reason is mandatory.');
        const actual = Number(modal.querySelector('#invoice-correction-actual-paid').value);
        const method = modal.querySelector('#invoice-correction-method').value;
        if (!['CASH', 'UPI', 'CARD'].includes(method)) throw new Error('Select the actual replacement tender method.');
        const user = this.authEngine ? this.authEngine.getCurrentSession() : null;
        const actorId = user && (user.employeeId || user.id);
        const actorName = user && (user.employeeName || user.name);
        if (!actorId || !actorName) throw new Error('A signed-in cashier identity is required.');
        if (Math.abs(preview.originalGrandTotal - invoiceTotal) > .02) {
          throw new Error('The saved tax engine preview does not reconcile to the issued invoice total. This bill needs manual investigation; no correction was recorded.');
        }
        const currentChanges = getChanges();
        if (Math.abs(Number(preview.actualPaidAmount) - actual) > 0.01 || JSON.stringify(currentChanges) !== JSON.stringify(preview.priceChanges || [])) {
          preview = null;
          throw new Error('The prices or actual received amount changed after preview. Preview the correction again.');
        }
        const taxLines = Array.isArray(preview.original.lineTaxes) ? preview.original.lineTaxes : [];
        const changes = currentChanges.map(change => {
          const byCode = change.itemId ? taxLines.filter(line => String(line.itemCode || '') === String(change.itemId)) : [];
          const byName = taxLines.filter(line => String(line.name || '') === String(change.itemName || ''));
          const indexedLine = Number.isInteger(change.itemIndex) ? taxLines[change.itemIndex] : null;
          const indexedMatches = indexedLine && (
            (change.itemId && String(indexedLine.itemCode || '') === String(change.itemId))
            || String(indexedLine.name || '') === String(change.itemName || '')
          );
          const taxLine = indexedMatches ? indexedLine : (byCode.length === 1 ? byCode[0] : (byCode.length === 0 && byName.length === 1 ? byName[0] : null));
          if (!taxLine) throw new Error('Unable to uniquely match corrected item "' + change.itemName + '" to its original tax line. No correction was recorded.');
          const taxType = String(taxLine.taxType || '').toUpperCase();
          const fallbackClass = String(change.fiscalClass || '').toUpperCase();
          const barClassification = ['BAR', 'ALCOHOL', 'LIQUOR', 'SPIRITS', 'BEER', 'WINE', 'ALCOHOL_SPIRITS', 'ALCOHOL_BEER', 'ALCOHOL_WINE'].includes(fallbackClass)
            || /ALCOHOL|LIQUOR|BEER|WINE|SPIRIT/.test(String(taxLine.taxCategoryCode || change.taxCategoryCode || '').toUpperCase());
          const fiscalClass = taxType === 'LIQUOR_VAT' ? 'BAR' : taxType === 'GST' ? 'FOOD' : (barClassification ? 'BAR' : (fallbackClass === 'FOOD' ? 'FOOD' : null));
          if (!['FOOD', 'BAR'].includes(fiscalClass)) throw new Error('Unable to determine the original fiscal classification for "' + change.itemName + '". No correction was recorded.');
          return { ...change, taxCategoryCode: taxLine.taxCategoryCode || change.taxCategoryCode, fiscalClass };
        });
        const authorisedSignatory = modal.querySelector('#invoice-correction-authorised-signatory').value.trim();
        if (!authorisedSignatory) throw new Error('An authorised signatory name is required for the correction document.');
        const recipient = {
          name: modal.querySelector('#invoice-correction-recipient-name').value.trim(),
          address: modal.querySelector('#invoice-correction-recipient-address').value.trim(),
          gstin: modal.querySelector('#invoice-correction-recipient-gstin').value.trim(),
          state: modal.querySelector('#invoice-correction-recipient-state').value.trim(),
          stateCode: modal.querySelector('#invoice-correction-recipient-state-code').value.trim()
        };
        if (!correctionOperationId) {
          correctionOperationId = 'CORR-' + sessionId + '-' + Date.now();
          correctionRecordId = 'ICN-' + sessionId + '-' + Date.now();
        }
        let correction = invoiceCorrectionModel.getForSession(sessionId, tenantId)
          .find(row => row.operationId === correctionOperationId) || null;
        if (!correction) {
          const documentDraft = {
            id: correctionRecordId, reason, taxAdjustments: preview.taxAdjustments,
            lineChanges: changes
          };
          const correctionDocuments = await invoiceCorrectionDocumentModel.createDocuments({
            correction: documentDraft, invoices, recipient, issuedBy: authorisedSignatory, tenantId,
            taxIncidenceNotPassedOn: modal.querySelector('#invoice-correction-tax-incidence').checked
          });
          correction = invoiceCorrectionModel.submit({
            sessionId, invoiceNumbers: invoices.map(inv => inv.invoiceNumber),
            reason, originalGrandTotal: invoiceTotal,
            correctedGrandTotal: preview.correctedGrandTotal,
            actualPaidAmount: actual, lineChanges: changes,
            taxAdjustments: preview.taxAdjustments,
            submittedBy: actorId, submittedByName: actorName, tenantId,
            operationId: correctionOperationId, correctionId: correctionRecordId,
            correctionDocuments,
            paymentMethod: method,
            correctionDocumentType: 'GST_SECTION_34_AND_MVAT_SECTION_63_ADJUSTMENT',
            deferCloudSync: true
          });
        }
        await invoiceCorrectionModel.syncToCloudAndConfirm(correction);
        const settlementAmount = Number(correction.actualPaidAmount || 0);
        const settlementMethod = correction.paymentMethod || method;
        await paymentModel.recordCorrectionSettlementAndSync({
          correctionId: correction.id, sessionId,
          invoiceNumber: invoices.map(inv => inv.invoiceNumber).join(','),
          originalPayments, actualEntries: settlementAmount > 0 ? [{ paymentMethod: settlementMethod, amount: settlementAmount }] : [],
          receivedBy: actorId, receivedByName: actorName, tenantId, reason: correction.reason
        });
        sessionModel.updateSession(sessionId, {
          correctedBillTotal: correction.correctedGrandTotal,
          amountCollected: settlementAmount,
          correctionId: correction.id,
          billStatus: correction.settlementStatus === 'BALANCE_DUE' ? 'PARTIAL' : 'PAID',
          paymentStatus: correction.settlementStatus
        });
        sessionAuditModel.logEvent({
          sessionId, eventType: 'POST_ISSUANCE_INVOICE_CORRECTED',
          actorId, actorName, actorRole: 'CASHIER',
          description: 'Issued invoice corrected with reason and append-only payment reconciliation',
          metadata: { correctionId: correction.id, invoiceNumbers: correction.invoiceNumbers, originalGrandTotal: correction.originalGrandTotal, correctedGrandTotal: correction.correctedGrandTotal, actualPaidAmount: settlementAmount, reason: correction.reason },
          tenantId
        });
        alert('Correction and payment ledger adjustment recorded. Linked correction document(s) are generated and ready to print; the supplier or authorised representative must sign them before issue. Original invoice is preserved.');
        close();
        this.updateContent(user);
      } catch (error) {
        correctionSubmitting = false;
        submitButton.disabled = false;
        submitButton.textContent = 'Record correction';
        alert(error.message || 'Unable to record invoice correction.');
      }
    });
  }

  renderPaymentsLedger() {
    const tenant=tenantModel.getPrimaryTenant()||{},tenantId=tenant.tenantId||'tenant_h0qc7wf';
    const all=paymentModel.getAllPayments(tenantId).filter(isRestaurantPayment),filter=this.paymentMethodFilters.payments||'ALL';
    let payments=this.filterViewRecords(all,'payments','receivedAt').filter(p=>(filter==='ALL'||String(p.paymentMethod||p.payment_method||'').toUpperCase()===filter));
    const q=String(this.viewSearchQueries.payments||'').toLowerCase();
    payments=payments.filter(p=>!q||[p.paymentId,p.invoiceNumber,p.billNumber,p.tableNumber,p.paymentMethod,p.referenceNo,p.receivedByName].some(v=>String(v??'').toLowerCase().includes(q)));
    const totals=['CASH','UPI','CARD'].map(m=>[m, this.filterViewRecords(all,'payments','receivedAt').filter(p=>String(p.paymentMethod||p.payment_method||'').toUpperCase()===m).reduce((n,p)=>n+Number(p.amount||0),0)]);
    const allInvoices=invoiceModel.getAllInvoices(tenantId).filter(isRestaurantInvoice);
    const revisions=(offlineStore.getCollection('bill_revisions')||[]).filter(r=>(r.tenantId||r.tenant_id)===tenantId);
    const revisionMap=new Map();
    revisions.forEach(rev=>{const sid=rev.sessionId||rev.session_id;if(!sid)return;const current=revisionMap.get(sid);if(!current||Number(rev.revisionNumber||rev.revision_number||0)>=Number(current.revisionNumber||current.revision_number||0))revisionMap.set(sid,rev);});
    const invoiceGroups=new Map();
    allInvoices.forEach(inv=>{const sid=inv.sessionId||inv.session_id;if(!sid)return;if(!invoiceGroups.has(sid))invoiceGroups.set(sid,[]);invoiceGroups.get(sid).push(inv);});
    const summary={total:{count:0,value:0},food:{count:0,value:0},mixed:{count:0,value:0},bar:{count:0,value:0},review:{count:0,value:0}};
    invoiceGroups.forEach((docs,sid)=>{
      // A bill belongs in the selected issue-date period when ANY official
      // fiscal document for that bill was issued in the period. Using the
      // earliest document incorrectly drops mixed bills whose Food and Bar
      // invoices were issued on different calendar days.
      const hasInvoiceInPeriod=hasInvoiceIssuedInPeriod(docs,doc=>
        this.filterViewRecords([doc],'payments','issuedAt').length>0
      );
      if(!hasInvoiceInPeriod)return;
      const revision=revisionMap.get(sid)||null;
      const fiscal=this.getBillFiscalInvoiceStatus(revision,docs);
      const revisionTotal=Number(revision&&revision.grandTotal);
      const combinedTotal=Number(docs.find(i=>Number.isFinite(Number(i.combinedGrandTotal)))?.combinedGrandTotal);
      const value=Number.isFinite(revisionTotal)&&revisionTotal>0?revisionTotal:(Number.isFinite(combinedTotal)&&combinedTotal>0?combinedTotal:docs.reduce((n,i)=>n+Number(i.grandTotal||i.grand_total||0),0));
      summary.total.count++;summary.total.value+=value;
      const key=fiscal.known&&fiscal.expectedClasses.length===1&&fiscal.expectedClasses[0]==='FOOD'?'food'
        :fiscal.known&&fiscal.expectedClasses.length===1&&fiscal.expectedClasses[0]==='BAR'?'bar'
        :fiscal.known&&fiscal.expectedClasses.length===2?'mixed':null;
      if(key){summary[key].count++;summary[key].value+=value;}
      if(!fiscal.known||!fiscal.complete){summary.review.count++;summary.review.value+=value;}
    });
    const money=n=>'₹'+Number(n||0).toFixed(2),esc=v=>String(v??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const metric=(label,main,detail)=>'<div class="card" style="padding:12px 14px;min-width:145px;background:var(--bg-surface-2);"><div style="font-size:.68rem;color:var(--text-muted);font-weight:800;">'+label+'</div><div style="font-size:1.18rem;font-weight:850;margin-top:4px;">'+main+'</div><div style="font-size:.76rem;color:var(--text-secondary);">'+detail+'</div></div>';
    return '<div style="display:flex;flex-direction:column;width:100%;padding:22px;overflow:auto;gap:18px;">'+
      '<div><h3 style="font-size:1.4rem;margin:0;font-weight:850;letter-spacing:-.02em;">💳 Payments Ledger</h3><p style="color:var(--text-muted);font-size:.82rem;margin:3px 0 0;">One row per actual payment received. Split Cash/UPI/Card payments remain separate transactions.</p></div>'+
      '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:space-between;">'+this.renderDateFilterBar('payments')+
        '<input id="input-search-payments" class="input-field" placeholder="Search payment, bill, invoice, reference…" value="'+esc(this.viewSearchQueries.payments)+'" style="width:250px;padding:8px 10px;"></div>'+
      '<div><div style="font-size:.72rem;color:var(--text-muted);font-weight:800;margin-bottom:7px;">BILL SUMMARY · FILTERED BY BILL / INVOICE ISSUE DATE</div>'+
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:9px;">'+
          metric('TOTAL BILLS',summary.total.count,'Bills in selected period')+
          metric('FOOD-ONLY BILLS',summary.food.count,money(summary.food.value))+
          metric('FOOD + BAR BILLS',summary.mixed.count,money(summary.mixed.value))+
          metric('BAR-ONLY BILLS',summary.bar.count,money(summary.bar.value))+
          metric('NEEDS REVIEW',summary.review.count,money(summary.review.value))+
          metric('FULL BILL VALUE',money(summary.total.value),summary.total.count+' bills with an invoice issued in period')+
        '</div></div>'+
      '<div style="font-size:.72rem;color:var(--text-muted);">Bill summary includes a customer bill when at least one of its Food / Liquor invoices was issued in the selected period, and shows the full finalized bill value. Invoice Register totals only the individual fiscal documents issued in that period, so the totals can differ when a split bill has documents issued on different dates. Collection rows below use payment received date.</div>'+
      '<div style="display:flex;gap:10px;flex-wrap:wrap;">'+totals.map(([m,v])=>'<div class="card" style="padding:12px 16px;min-width:145px;background:var(--bg-surface-2);"><div style="font-size:.7rem;color:var(--text-muted);font-weight:800;">'+m+' COLLECTIONS</div><div style="font-size:1.2rem;font-weight:800;margin-top:4px;">'+money(v)+'</div></div>').join('')+'</div>'+
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><strong style="font-size:.8rem;">Payment Type</strong><select id="payment-method-filter" class="input-field" style="padding:7px 10px;width:150px;"><option value="ALL" '+(filter==='ALL'?'selected':'')+'>All Methods</option><option value="CASH" '+(filter==='CASH'?'selected':'')+'>Cash</option><option value="UPI" '+(filter==='UPI'?'selected':'')+'>UPI</option><option value="CARD" '+(filter==='CARD'?'selected':'')+'>Card</option></select></div>'+
      '<div class="card" style="padding:0;overflow:auto;border:1px solid var(--border-subtle);"><table style="width:100%;border-collapse:collapse;font-size:.82rem;min-width:1150px;">'+
      '<thead><tr style="background:var(--bg-surface-2);text-align:left;color:var(--text-secondary);"><th style="padding:11px;"><input type="checkbox" class="select-all-rows" data-select-view="payments" aria-label="Select all payments"></th><th style="padding:11px;">Payment ID</th><th>Date & Time</th><th>Bill</th><th>Invoice</th><th>Table</th><th>Method / Entry</th><th>Reference</th><th style="text-align:right;">Amount</th><th>Cashier</th><th>Actions</th></tr></thead><tbody>'+
      (payments.map(p=>'<tr style="border-top:1px solid var(--border-subtle);"><td style="padding:10px;"><input type="checkbox" class="select-report-row" data-select-view="payments" data-row-key="'+esc(String(p.paymentId||p.id||''))+'" '+(this.selectedReportRows.payments.has(String(p.paymentId||p.id||''))?'checked':'')+'></td><td style="padding:10px;font-family:monospace;">'+esc(p.paymentId||p.id)+'</td><td>'+esc(new Date(p.receivedAt||p.createdAt||p.created_at||Date.now()).toLocaleString())+'</td><td>'+esc(p.billNumber||'—')+'</td><td style="font-weight:700;color:var(--accent-primary);">'+esc(p.invoiceNumber||p.invoice_number||'—')+'</td><td>'+esc(this.getCashierTableLabel(p))+'</td><td>'+esc(p.paymentMethod||p.payment_method||'—')+'<div style="font-size:.68rem;color:var(--text-muted);">'+esc(p.entryType||p.entry_type||'COLLECTION')+'</div></td><td>'+esc(p.referenceNo||p.reference_no||'—')+'</td><td style="text-align:right;font-weight:800;color:'+(Number(p.amount)<0?'var(--status-danger)':'inherit')+';">'+money(p.amount)+'</td><td>'+esc(p.receivedByName||'Cashier')+'</td><td><button class="btn-secondary btn-view-customer-copy" data-session-id="'+esc(p.sessionId||p.session_id)+'" style="padding:5px 7px;">Bill</button> <button class="btn-secondary btn-view-linked-invoices" data-session-id="'+esc(p.sessionId||p.session_id)+'" style="padding:5px 7px;">Invoice(s)</button></td></tr>').join('')||'<tr><td colspan="11" style="padding:22px;text-align:center;color:var(--text-muted);">No payments for this period and payment type.</td></tr>')+
      '</tbody></table></div></div>';
  }

  renderCashierReports() {
    const tenant=tenantModel.getPrimaryTenant()||{},tenantId=tenant.tenantId||'tenant_h0qc7wf';
    const allInvoices=invoiceModel.getAllInvoices(tenantId).filter(isRestaurantInvoice);
    const invoices=this.filterViewRecords(allInvoices,'reports','issuedAt');
    const allPayments=paymentModel.getAllPayments(tenantId).filter(isRestaurantPayment);
    const payments=this.filterViewRecords(allPayments,'reports','receivedAt');
    const allWaivers=commercialWaiverModel.getAll(tenantId);
    const sessions=sessionModel.getAllSessions(tenantId)||[];
    const sessionMap=new Map(sessions.map(s=>[s.id||s.sessionId,s]));
    const revisions=(offlineStore.getCollection('bill_revisions')||[]).filter(r=>(r.tenantId||r.tenant_id)===tenantId);
    const allBySession=new Map();
    allInvoices.forEach(inv=>{const sid=inv.sessionId||inv.session_id;if(!sid)return;if(!allBySession.has(sid))allBySession.set(sid,[]);allBySession.get(sid).push(inv);});
    const groups=new Map();
    invoices.forEach(inv=>{const sid=inv.sessionId||inv.session_id;if(!sid)return;if(!groups.has(sid))groups.set(sid,{sid,invoices:allBySession.get(sid)||[],session:sessionMap.get(sid)||{}});});
    const q=String(this.viewSearchQueries.reports||'').toLowerCase(),method=this.paymentMethodFilters.reports||'ALL';
    const money=n=>'₹'+Number(n||0).toFixed(2),esc=v=>String(v??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    let rows=Array.from(groups.values()).map(g=>{
      const revs=revisions.filter(r=>(r.sessionId||r.session_id)===g.sid).sort((a,b)=>Number(a.revisionNumber||a.revision_number||0)-Number(b.revisionNumber||b.revision_number||0)),latest=revs[revs.length-1]||{};
      const invs=g.invoices;
      const comp=String(latest.settlementType||latest.settlement_type||'').toUpperCase()==='COMPLIMENTARY';
      const fiscalStatus=this.getBillFiscalInvoiceStatus(latest,invs);
      const allSessionPayments=allPayments.filter(p=>(p.sessionId||p.session_id)===g.sid);
      const periodPayments=payments.filter(p=>(p.sessionId||p.session_id)===g.sid);
      const selectedPayments=periodPayments.filter(p=>method==='ALL'||String(p.paymentMethod||p.payment_method||'').toUpperCase()===method);
      const revisionValue=Number(latest.grandTotal), combinedValue=Number(invs.find(i=>Number.isFinite(Number(i.combinedGrandTotal)))?.combinedGrandTotal), billValue=Number.isFinite(revisionValue)&&revisionValue>0?revisionValue:(Number.isFinite(combinedValue)&&combinedValue>0?combinedValue:invs.reduce((n,i)=>n+Number(i.grandTotal||i.grand_total||0),0));
      const collected=periodPayments.reduce((n,p)=>n+Number(p.amount||0),0);
      const allCollected=allSessionPayments.reduce((n,p)=>n+Number(p.amount||0),0);
      const waivers=allWaivers.filter(w=>(w.sessionId||w.session_id)===g.sid);
      const waived=waivers.reduce((n,w)=>n+Number(w.amount||0),0);
      const outstanding=comp?0:Math.max(0,Math.round((billValue-allCollected-waived)*100)/100);
      const status=comp?'COMPLIMENTARY':outstanding<=.01?(waived>0?'SETTLED WITH WAIVER':'PAID'):allCollected>0?'PARTIAL':'UNPAID';
      const guest=Number(g.session.guestCount??g.session.guest_count)||0;
      const paymentCashier=allSessionPayments.map(p=>p.receivedByName||p.received_by_name).find(Boolean);
      const waiverCashier=waivers.map(w=>w.cashierName||w.cashier_name).find(Boolean);
      const invoiceCashier=invs.map(i=>i.cashierName||i.cashier_name).find(Boolean);
      const revCashier=latest.cashierName||latest.cashier_name;
      return {...g,invs,latest,comp,billValue,collected:allCollected,waivers,waived,outstanding,status,settlementStatus:status,guest,periodPayments,selectedPayments,
        invoiceIntegrity:fiscalStatus,foodInvoice:fiscalStatus.foodInvoice,barInvoice:fiscalStatus.barInvoice,
        discount:invs.reduce((n,i)=>n+Number(i.discountsTotal||0),0),
        paymentMethods:Array.from(new Set(allSessionPayments.map(p=>String(p.paymentMethod||p.payment_method||'').toUpperCase()))),
        cashier:paymentCashier||waiverCashier||invoiceCashier||revCashier||'—',billFinalizedAt:latest.finalizedAt||latest.finalized_at||latest.createdAt||latest.created_at||'',foodIssuedAt:fiscalStatus.foodInvoice?.issuedAt||fiscalStatus.foodInvoice?.issued_at||fiscalStatus.foodInvoice?.createdAt||fiscalStatus.foodInvoice?.created_at||'',barIssuedAt:fiscalStatus.barInvoice?.issuedAt||fiscalStatus.barInvoice?.issued_at||fiscalStatus.barInvoice?.createdAt||fiscalStatus.barInvoice?.created_at||''};
    }).filter(r=>(method==='ALL'||r.selectedPayments.length>0)&&(!q||[r.invs.map(i=>i.invoiceNumber).join(' '),r.invs[0]?.billNumber,r.sid,r.session.tableNumber,r.cashier].some(v=>String(v??'').toLowerCase().includes(q))));
    const reportSessionIds=new Set(rows.map(r=>r.sid));
    const periodReportPayments=payments.filter(p=>reportSessionIds.has(p.sessionId||p.session_id)&&(method==='ALL'||String(p.paymentMethod||p.payment_method||'').toUpperCase()===method));
    const totalBills=rows.length,gross=rows.reduce((n,r)=>n+r.invs.reduce((a,i)=>a+Number(i.grossSales||0),0),0),
      discount=rows.reduce((n,r)=>n+r.discount,0),billValue=rows.reduce((n,r)=>n+r.billValue,0),
      collected=periodReportPayments.reduce((n,p)=>n+Number(p.amount||0),0),compValue=rows.filter(r=>r.comp).reduce((n,r)=>n+r.billValue,0),
      collectedToDate=rows.reduce((n,r)=>n+r.collected,0),
      waivedTotal=rows.reduce((n,r)=>n+r.waived,0),
      outstandingTotal=rows.reduce((n,r)=>n+r.outstanding,0),
      unpaid=rows.filter(r=>r.status==='UNPAID'||r.status==='PARTIAL').length,covers=rows.reduce((n,r)=>n+r.guest,0),
      knownCovers=rows.filter(r=>r.guest>0).length,avgBill=totalBills?billValue/totalBills:0,avgSpend=covers?billValue/covers:0;
    const methodTotal=m=>periodReportPayments.filter(p=>String(p.paymentMethod||p.payment_method||'').toUpperCase()===m).reduce((n,p)=>n+Number(p.amount||0),0);
    const cash=methodTotal('CASH'),upi=methodTotal('UPI'),card=methodTotal('CARD');
    const compRows=rows.filter(r=>r.comp);
    const recalled=sessions.flatMap(s=>sessionAuditModel.getAuditLogsForSession(s.id||s.sessionId,tenantId)).filter(e=>String(e.eventType||e.event_type).toUpperCase().includes('RECALL')&&this.isRecordInDateRange(e.timestamp||e.createdAt,this.getViewDateFilter('reports').preset)).length;
    return `<div style="display:flex;flex-direction:column;width:100%;padding:22px;overflow:auto;gap:18px;">
      <div><h3 style="font-size:1.4rem;margin:0;font-weight:850;letter-spacing:-.02em;">📊 Cashier Reports</h3><p style="color:var(--text-muted);font-size:.82rem;margin:3px 0 0;">One row per customer bill. Bill inclusion uses invoice issue date; period collections use payment received date; settlement is calculated to date.</p></div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">${this.renderDateFilterBar('reports')}<input id="input-cashier-report-search" class="input-field" placeholder="Search bill, invoice, table or cashier…" value="${esc(this.viewSearchQueries.reports)}" style="width:250px;padding:8px 10px;"></div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><strong style="font-size:.8rem;">Payment Type</strong><select id="report-payment-method-filter" class="input-field" style="padding:7px 10px;width:150px;"><option value="ALL" ${method==='ALL'?'selected':''}>All Methods</option><option value="CASH" ${method==='CASH'?'selected':''}>Cash</option><option value="UPI" ${method==='UPI'?'selected':''}>UPI</option><option value="CARD" ${method==='CARD'?'selected':''}>Card</option></select><span style="font-size:.75rem;color:var(--text-muted);">Payment filter applies to bill rows and report export; totals below reflect the selected bills.</span></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:9px;">${[['Bills',totalBills],['Bill Value',money(billValue)],['Gross Sales',money(gross)],['Discounts',money(discount)],['Collected in Period',money(collected)],['Collected to Date',money(collectedToDate)],['Waived',money(waivedTotal)],['Outstanding Amount',money(outstandingTotal)],['Outstanding Bills',unpaid],['Complimentary',money(compValue)],['Average Bill',money(avgBill)],['Covers',covers],['Spend / Pax',covers?money(avgSpend):'—']].map(([l,v])=>`<div class="card" style="padding:12px;background:var(--bg-surface-2);"><div style="font-size:.68rem;color:var(--text-muted);font-weight:800;text-transform:uppercase;">${l}</div><div style="font-size:1.12rem;font-weight:800;margin-top:4px;">${v}</div></div>`).join('')}</div>
      <div style="display:grid;grid-template-columns:repeat(3,minmax(130px,1fr));gap:9px;">${[['Cash',cash],['UPI',upi],['Card',card]].map(([l,v])=>`<div class="card" style="padding:12px;background:var(--bg-surface-2);"><div style="font-size:.68rem;color:var(--text-muted);font-weight:800;">${l} COLLECTIONS · PERIOD</div><div style="font-size:1.12rem;font-weight:800;margin-top:4px;">${money(v)}</div></div>`).join('')}</div>
      <div class="card" style="padding:0;overflow:hidden;">
        <div style="padding:12px 14px;font-weight:800;display:flex;align-items:center;justify-content:space-between;gap:12px;">
          <span>Bill Register (${rows.length})</span>
          <span style="font-size:.7rem;font-weight:600;color:var(--text-muted);">Scroll horizontally to view all columns</span>
        </div>
        <div class="cashier-bill-register-scroll" style="width:100%;overflow-x:auto;overflow-y:hidden;border-top:1px solid var(--border-subtle);-webkit-overflow-scrolling:touch;">
          <table class="cashier-bill-register-table" style="width:100%;min-width:2700px;table-layout:fixed;border-collapse:separate;border-spacing:0;font-size:.76rem;">
            <colgroup><col style="width:42px;"><col style="width:145px;"><col style="width:165px;"><col style="width:145px;"><col style="width:165px;"><col style="width:145px;"><col style="width:165px;"><col style="width:76px;"><col style="width:72px;"><col style="width:160px;"><col style="width:112px;"><col style="width:92px;"><col style="width:142px;"><col style="width:125px;"><col style="width:130px;"><col style="width:95px;"><col style="width:180px;"><col style="width:120px;"><col style="width:115px;"><col style="width:125px;"><col style="width:150px;"></colgroup>
            <thead><tr style="background:var(--bg-surface-2);text-align:left;color:var(--text-secondary);"><th><input type="checkbox" class="select-all-rows" data-select-view="reports" aria-label="Select all bills"></th><th>Bill Number</th><th>Bill Finalized At</th><th>Food Invoice</th><th>Food Invoice Issued At</th><th>Liquor Invoice</th><th>Liquor Invoice Issued At</th><th>Table</th><th>Pax</th><th>Invoice Integrity</th><th style="text-align:right;">Bill Value</th><th style="text-align:right;">Discount</th><th>Settlement</th><th>Payment Method</th><th style="text-align:right;">Collected to Date</th><th style="text-align:right;">Waived</th><th>Waiver Reason</th><th style="text-align:right;">Outstanding</th><th style="text-align:right;">Avg / Pax</th><th>Cashier</th><th>Actions</th></tr></thead><tbody>
        ${rows.map(r=>{const food=r.foodInvoice,bar=r.barInvoice,integrityStyle=r.invoiceIntegrity.complete?'color:var(--status-success);font-weight:800;':r.invoiceIntegrity.known?'color:var(--status-danger);font-weight:800;':'color:var(--text-muted);';return `<tr style="border-top:1px solid var(--border-subtle);"><td style="padding:9px;"><input type="checkbox" class="select-report-row" data-select-view="reports" data-row-key="${esc(String(r.sid))}" ${this.selectedReportRows.reports.has(String(r.sid))?'checked':''}></td><td style="padding:9px;font-weight:800;">${esc(r.invs[0]?.billNumber||'—')}</td><td>${esc(r.billFinalizedAt?new Date(r.billFinalizedAt).toLocaleString():'—')}</td><td>${food?esc(food.invoiceNumber):'—'}</td><td>${esc(r.foodIssuedAt?new Date(r.foodIssuedAt).toLocaleString():'—')}</td><td>${bar?esc(bar.invoiceNumber):'—'}</td><td>${esc(r.barIssuedAt?new Date(r.barIssuedAt).toLocaleString():'—')}</td><td>${esc(this.getCashierTableLabel(r.session,r.invs[0]))}</td><td style="text-align:center;">${r.guest||'Not recorded'}</td><td style="${integrityStyle}" title="${esc(r.invoiceIntegrity.label)}">${esc(r.invoiceIntegrity.label)}</td><td style="text-align:right;font-weight:800;">${money(r.billValue)}</td><td style="text-align:right;">${money(r.discount)}</td><td>${r.settlementStatus}</td><td>${esc(r.paymentMethods.join(' + ')||'—')}</td><td style="text-align:right;">${money(r.collected)}</td><td style="text-align:right;">${money(r.waived)}</td><td title="${esc(r.waivers.map(w=>w.reason).join(' | '))}">${esc(r.waivers.map(w=>w.reason).join('; ')||'—')}</td><td style="text-align:right;">${money(r.outstanding)}</td><td style="text-align:right;">${r.guest?money(r.billValue/r.guest):'—'}</td><td>${esc(r.cashier)}</td><td><button class="btn-secondary btn-view-customer-copy" data-session-id="${esc(r.sid)}" style="padding:5px 7px;">Bill</button> ${food?'<button class="btn-secondary btn-reprint-invoice" data-session-id="'+esc(r.sid)+'" data-invoice-id="'+esc(food.id)+'" style="padding:5px 7px;">Food</button>':''} ${bar?'<button class="btn-secondary btn-reprint-invoice" data-session-id="'+esc(r.sid)+'" data-invoice-id="'+esc(bar.id)+'" style="padding:5px 7px;">Liquor</button>':''}</td></tr>`;}).join('')||'<tr><td colspan="21" style="padding:22px;text-align:center;color:var(--text-muted);">No bills match this period and payment type.</td></tr>'}
        </tbody></table>
        </div>
        <style>
          .cashier-bill-register-table th,.cashier-bill-register-table td{box-sizing:border-box;padding:10px 11px;border-bottom:1px solid var(--border-subtle);vertical-align:middle;line-height:1.35;overflow-wrap:anywhere;word-break:normal;}
          .cashier-bill-register-table th{font-size:.69rem;font-weight:800;white-space:normal;letter-spacing:.01em;line-height:1.25;}
          .cashier-bill-register-table td{font-size:.75rem;}
          .cashier-bill-register-table tbody tr:last-child td{border-bottom:0;}
          .cashier-bill-register-table tbody tr:hover{background:var(--bg-surface-2);}
          .cashier-bill-register-table td:nth-child(1),.cashier-bill-register-table th:nth-child(1){text-align:center;padding-left:8px;padding-right:8px;}
          .cashier-bill-register-table td:nth-child(11),.cashier-bill-register-table td:nth-child(12),.cashier-bill-register-table td:nth-child(15),.cashier-bill-register-table td:nth-child(16),.cashier-bill-register-table td:nth-child(18),.cashier-bill-register-table td:nth-child(19){font-variant-numeric:tabular-nums;white-space:nowrap;}
          .cashier-bill-register-table td:nth-child(21){white-space:nowrap;}
          .cashier-bill-register-scroll{scrollbar-gutter:stable;}
          .cashier-bill-register-scroll::-webkit-scrollbar{height:10px;}
        </style>
      </div>
      <div class="card" style="padding:13px;"><strong>Complimentary Register</strong>${compRows.length?compRows.map(r=>`<div style="display:flex;justify-content:space-between;padding:7px 0;border-top:1px solid var(--border-subtle);font-size:.82rem;"><span>${esc(r.invs[0]?.billNumber||r.sid)} · ${esc(r.latest.complimentaryReason||r.latest.complimentary_reason||'')}</span><strong>${money(r.billValue)}</strong></div>`).join(''):'<div style="font-size:.82rem;color:var(--text-muted);margin-top:7px;">No complimentary bills in this period.</div>'}</div>
      <div style="font-size:.72rem;color:var(--text-muted);">Bill Value and bill counts use invoice issue date (a bill is included if any fiscal document was issued in the period). Bill Finalized At comes from the latest finalized bill revision; Food and Liquor Invoice Issued At are the individual fiscal document issue timestamps. Collected in Period and payment-method totals use payment received date. Collected to Date, Waived, Settlement and Outstanding use all recorded settlement activity to date. Covers count unique table sessions once; missing guest counts are excluded from average spend per guest.</div>
    </div>`;
  }

  isRecordInDateRange(rawDate, dateRange = 'today') {
    if (dateRange === 'all') return true;
    if (!rawDate) return false;
    const t = new Date(rawDate).getTime();
    if (!Number.isFinite(t)) return false;
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const end = new Date(start);
    if (dateRange === 'yesterday') { start.setDate(start.getDate() - 1); end.setTime(start.getTime() + 86400000 - 1); }
    else if (dateRange === 'week') start.setDate(start.getDate() - 6);
    else if (dateRange === 'month') start.setDate(start.getDate() - 29);
    else end.setTime(start.getTime() + 86400000 - 1);
    return t >= start.getTime() && t <= end.getTime();
  }

  renderMyShiftView() {
    const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
    const cashierName = sessionUser ? (sessionUser.employeeName || sessionUser.name || 'Cashier') : 'Cashier Desk';

    // The real open/close lifecycle lives in the shared CashRegisterPanel
    // (CASHIER-01 / RESTAURANT) — mounted in bindEvents once this HTML is in
    // the DOM, so the Retail and Cashier tills behave identically.
    return `
      <div style="display:flex; flex-direction:column; width:100%; padding:20px; overflow-y:auto; gap:16px;">
        <div>
          <h3 style="font-size:1.4rem; margin:0; font-weight:800;">🕐 Cashier Shift & Cash Box</h3>
          <p style="color:var(--text-muted); font-size:0.85rem; margin:2px 0 0;">Signed in as <strong style="color:var(--text-primary);">${cashierName}</strong>. Verify the float at open, track the live drawer through the shift, and reconcile with a physical count at end of day.</p>
        </div>
        <div id="cashier-shift-panel-mount" style="flex:1; min-height:0;"></div>
      </div>
    `;
  }

  bindEvents() {
    if (!this.container) return;

    const emergencyBillBtn = this.container.querySelector('#btn-cashier-emergency-bill');
    if (emergencyBillBtn) {
      emergencyBillBtn.addEventListener('click', () => {
        const mount = this.container.querySelector('#cashier-modal-mount');
        if (!mount) return;
        const modal = new CashierEmergencyBillModal({
          onClose: () => modal.root && modal.root.remove(),
          onCreated: (session, revision) => {
            this.selectedSessionId = session.id;
            this.selectedRevisionIndex = null;
            this.inboxSubTab = 'needs_review';
            const user = this.authEngine ? this.authEngine.getCurrentSession() : null;
            this.updateContent(user);
            const printModal = new TaxInvoicePrintModal({
              sessionId: session.id,
              provisional: true,
              onClose: () => {}
            });
            const printMount = this.container.querySelector('#cashier-modal-mount');
            if (printMount) printMount.appendChild(printModal.render());
            alert(`Emergency bill generated for Table ${session.tableCode}. No KOT/BOT or inventory movement was created. Review the customer copy, then use Generate Invoice in the bill inspector when approved.`);
          }
        });
        mount.appendChild(modal.render());
      });
    }

    // Independent date controls for Invoice Register, Payments Ledger and Cashier Reports.
    this.container.querySelectorAll('.btn-date-filter').forEach(btn => btn.addEventListener('click', () => {
      const view = btn.dataset.dateView;
      if (!this.viewDateFilters[view]) return;
      this.viewDateFilters[view] = { preset: btn.dataset.dateFilter, from: '', to: '' };
      this.updateContent(this.authEngine ? this.authEngine.getCurrentSession() : null);
    }));
    this.container.querySelectorAll('.date-range-input').forEach(input => input.addEventListener('change', () => {
      const view = input.dataset.dateView, bound = input.dataset.dateBound;
      if (!this.viewDateFilters[view]) return;
      this.viewDateFilters[view][bound] = input.value;
      this.viewDateFilters[view].preset = '';
      const f = this.viewDateFilters[view];
      if (f.from && f.to && f.from > f.to) { alert('From Date must be on or before To Date.'); f[bound] = ''; }
      this.updateContent(this.authEngine ? this.authEngine.getCurrentSession() : null);
    }));
    this.container.querySelectorAll('.btn-clear-date-range').forEach(btn => btn.addEventListener('click', () => {
      const view = btn.dataset.dateView;
      if (this.viewDateFilters[view]) this.viewDateFilters[view] = { preset: 'all', from: '', to: '' };
      this.updateContent(this.authEngine ? this.authEngine.getCurrentSession() : null);
    }));
    this.container.querySelectorAll('.export-format-select').forEach(select=>select.addEventListener('change',()=>{this.exportFormats[select.dataset.exportView]=select.value;}));
    this.container.querySelectorAll('.btn-export-data').forEach(btn => btn.addEventListener('click', () => {
      this.exportViewData(btn.dataset.exportView);
    }));

    // Row selection is scoped to each tab. Select-all applies to the currently visible (filtered) rows.
    this.container.querySelectorAll('.select-report-row').forEach(box => box.addEventListener('change', () => {
      const view=box.dataset.selectView,key=box.dataset.rowKey;if(!this.selectedReportRows[view])return;
      if(box.checked)this.selectedReportRows[view].add(key);else this.selectedReportRows[view].delete(key);
      const count=this.selectedReportRows[view].size,button=this.container.querySelector(`.btn-export-data[data-export-view="${view}"]`);
      if(button)button.textContent=count?`↓ Download Selected (${count})`:'↓ Download Report';
      const all=this.container.querySelector(`.select-all-rows[data-select-view="${view}"]`);
      if(all){const visible=[...this.container.querySelectorAll(`.select-report-row[data-select-view="${view}"]`)];all.checked=visible.length>0&&visible.every(x=>x.checked);all.indeterminate=visible.some(x=>x.checked)&&!all.checked;}
    }));
    this.container.querySelectorAll('.select-all-rows').forEach(box=>box.addEventListener('change',()=>{
      const view=box.dataset.selectView;if(!this.selectedReportRows[view])return;
      this.container.querySelectorAll(`.select-report-row[data-select-view="${view}"]`).forEach(row=>{row.checked=box.checked;if(box.checked)this.selectedReportRows[view].add(row.dataset.rowKey);else this.selectedReportRows[view].delete(row.dataset.rowKey);});
      const button=this.container.querySelector(`.btn-export-data[data-export-view="${view}"]`),count=this.selectedReportRows[view].size;
      if(button)button.textContent=count?`↓ Download Selected (${count})`:'↓ Download Report';
    }));
    ['payments','reports'].forEach(view=>{const selector=view==='reports'?'#report-payment-method-filter':'#payment-method-filter';const control=this.container.querySelector(selector);if(control)control.addEventListener('change',()=>{this.paymentMethodFilters[view]=control.value;this.updateContent(this.authEngine?this.authEngine.getCurrentSession():null);});});




    // KPI cards click handler -> sets subtab
    this.container.querySelectorAll('.kpi-card').forEach(card => {
      card.addEventListener('click', () => {
        this.activeMainTab = 'inbox';
        this.inboxSubTab = card.dataset.subtab;
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        this.updateContent(sessionUser);
      });
    });

    // Inbox subtab buttons -> sets subtab
    this.container.querySelectorAll('.btn-inbox-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeMainTab = 'inbox';
        this.inboxSubTab = btn.dataset.subtab;
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        this.updateContent(sessionUser);
      });
    });

    this.container.querySelectorAll('.btn-view-customer-copy').forEach(btn=>btn.addEventListener('click',()=>{
      const sid=btn.dataset.sessionId;if(!sid)return;
      const printer=new TaxInvoicePrintModal({sessionId:sid,provisional:true,onClose:()=>{}});
      printer.printDirect().catch(err=>alert(err.message||'Unable to print customer copy.'));
    }));
    this.container.querySelectorAll('.btn-view-linked-invoices').forEach(btn=>btn.addEventListener('click',()=>{
      const sid=btn.dataset.sessionId;if(!sid)return;
      const linked=invoiceModel.getAllInvoicesForSession(sid);
      if(!linked.length){alert('No official invoice is linked to this bill.');return;}
      const printer=new TaxInvoicePrintModal({sessionId:sid,onClose:()=>{}});
      printer.printDirect().catch(err=>alert(err.message||'Unable to print linked invoices.'));
    }));

    // Invoice Register reprint is direct and read-only; it never issues a new number.
    this.container.querySelectorAll('.btn-reprint-invoice').forEach(btn => {
      btn.addEventListener('click', () => {
        const printer = new TaxInvoicePrintModal({
          sessionId: btn.dataset.sessionId,
          invoiceId: btn.dataset.invoiceId || null,
          onClose: () => {}
        });
        printer.printDirect().catch(err => alert(err.message || 'Unable to reprint invoice.'));
      });
    });

    this.container.querySelectorAll('.btn-open-invoice-correction').forEach(btn => btn.addEventListener('click', () => {
      this.openInvoiceCorrectionModal(btn.dataset.sessionId);
    }));
    this.container.querySelectorAll('.btn-print-invoice-correction').forEach(btn => btn.addEventListener('click', () => {
      this.printInvoiceCorrectionDocuments(btn.dataset.sessionId);
    }));

    // Search query listener for Invoice Register
    const reportSearch=this.container.querySelector('#input-cashier-report-search');
    if(reportSearch)reportSearch.addEventListener('input',e=>{this.viewSearchQueries.reports=e.target.value;const pos=reportSearch.selectionStart;this.updateContent(this.authEngine?this.authEngine.getCurrentSession():null);const next=this.container.querySelector('#input-cashier-report-search');if(next){next.focus();next.setSelectionRange(pos,pos);}});
    const paymentSearch=this.container.querySelector('#input-search-payments');
    if(paymentSearch)paymentSearch.addEventListener('input',e=>{this.viewSearchQueries.payments=e.target.value;const pos=paymentSearch.selectionStart;this.updateContent(this.authEngine?this.authEngine.getCurrentSession():null);const next=this.container.querySelector('#input-search-payments');if(next){next.focus();next.setSelectionRange(pos,pos);}});
    const searchInput = this.container.querySelector('#input-search-invoices');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        this.viewSearchQueries.invoices = e.target.value;
        const pos = searchInput.selectionStart;
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        this.updateContent(sessionUser);
        const next = this.container.querySelector('#input-search-invoices');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      });
    }

    // Cashier Cash Box (CASHIER-01 / RESTAURANT) — mount the shared register
    // panel once the shift tab markup is in the DOM. A prior panel is torn down
    // first because bindEvents runs on every updateContent re-render.
    const shiftMount = this.container.querySelector('#cashier-shift-panel-mount');
    if (shiftMount) {
      if (this._shiftPanel && typeof this._shiftPanel.destroy === 'function') {
        try { this._shiftPanel.destroy(); } catch (_) {}
        this._shiftPanel = null;
      }
      const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
      const tenant = tenantModel.getPrimaryTenant() || {};
      this._shiftPanel = new CashRegisterPanel({
        platformEventBus: this.platformEventBus,
        businessUnit: 'RESTAURANT',
        registerId: 'CASHIER-01',
        tenantId: (sessionUser && (sessionUser.tenantId || sessionUser.tenant_id)) || tenant.tenantId || 'tenant_h0qc7wf',
        session: sessionUser || {},
        labels: {
          title: '💵 Cash Box',
          subtitle: 'Verify the float at open, track the live drawer through the shift, and reconcile with a physical count at end of day. You cannot close while bills remain unsettled.',
          openButton: 'Open Cash Box',
          closeButton: 'End of Day · Close Cash Box',
          operatorFallback: 'Cashier Desk'
        }
      });
      this._shiftPanel.render(shiftMount, sessionUser || {});
    }

    this.bindInboxEvents();
  }

  bindInboxEvents() {
    if (!this.container) return;

    // Bill inbox card click selection
    this.container.querySelectorAll('.bill-inbox-card').forEach(card => {
      card.addEventListener('click', () => {
        this.selectedSessionId = card.dataset.sessionId;
        this.selectedRevisionIndex = null;
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        this.updateContent(sessionUser);
      });
    });

    // Revision version selector change
    const revSelect = this.container.querySelector('#select-revision-version');
    if (revSelect) {
      revSelect.addEventListener('change', (e) => {
        this.selectedRevisionIndex = parseInt(e.target.value, 10);
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        this.updateContent(sessionUser);
      });
    }

    // View Session Audit Trail Modal Trigger
    const auditBtn = this.container.querySelector('#btn-view-session-audit');
    if (auditBtn) {
      auditBtn.addEventListener('click', () => {
        if (!this.selectedSessionId) return;
        this.openAuditTrailModal(this.selectedSessionId);
      });
    }

    const editBillBtn = this.container.querySelector('#btn-cashier-edit-bill');
    if (editBillBtn) {
      editBillBtn.addEventListener('click', () => {
        if (!this.selectedSessionId) return;
        const mount = this.container.querySelector('#cashier-modal-mount');
        if (!mount) return;
        const modal = new CashierBillEditModal({
          sessionId: this.selectedSessionId,
          onClose: () => modal.root && modal.root.remove(),
          onSaved: (session) => {
            const user = this.authEngine ? this.authEngine.getCurrentSession() : null;
            this.updateContent(user);
            const printModal = new TaxInvoicePrintModal({sessionId:session.id,provisional:true,onClose:()=>{}});
            const target = this.container.querySelector('#cashier-modal-mount');
            if (target) target.appendChild(printModal.render());
          }
        });
        mount.appendChild(modal.render());
      });
    }

    // 1. Recall to Waiter Action (Guarded)
    const recallBtn = this.container.querySelector('#btn-cashier-recall');
    if (recallBtn) {
      recallBtn.addEventListener('click', () => {
        if (!this.selectedSessionId) return;
        const reason = prompt('Enter reason for recalling bill to Waiter:', 'Item order modification required');
        if (reason === null) return;

        const res = sessionStateMachine.recallBill(this.selectedSessionId, reason, 'CASHIER');
        if (res && res.success) {
          alert(`↩ Bill for Session ${this.selectedSessionId} recalled to Waiter console! Session state updated to WAITER_REVISION_REQUIRED.`);
          const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
          this.updateContent(sessionUser);
        } else {
          alert(`Cannot recall bill: ${res ? res.error : 'Unknown error'}`);
        }
      });
    }

    // CA Flagged Discrepancy: Cashier Settle Banner Button
    const btnSettleFlagged = this.container.querySelector('.btn-cashier-settle-flagged');
    if (btnSettleFlagged) {
      btnSettleFlagged.addEventListener('click', () => {
        const excId = btnSettleFlagged.dataset.excId;
        const invNumber = btnSettleFlagged.dataset.invNumber;
        const sessId = btnSettleFlagged.dataset.sessId;
        const diff = parseFloat(btnSettleFlagged.dataset.diff) || 0;

        const pAmt = Math.abs(diff) || 100;
        const method = prompt(`Record Missing Settlement for Flagged Invoice ${invNumber}:\nEnter Payment Method (CASH / UPI / CARD):`, 'UPI');
        if (!method) return;

        const refNo = prompt(`Enter Transaction Reference Number (e.g. UPI/984271039 or Cash Receipt Ref):`, `REF-${Math.floor(100000 + Math.random() * 900000)}`);
        if (!refNo) return;

        paymentModel.recordPayment({
          sessionId: sessId,
          invoiceNumber: invNumber,
          amount: pAmt,
          paymentMethod: method.toUpperCase(),
          referenceNo: refNo,
          status: 'SETTLED',
          notes: 'Settled by Cashier via CA Discrepancy Resolution Banner'
        });

        accountingProjectionService.proposeResolution(excId, {
          resolutionType: 'PAYMENT_RECORDED',
          resolutionReason: `Settled by Cashier: ₹${pAmt} via ${method.toUpperCase()} (${refNo})`
        }, 'Cashier');

        alert(`✅ Settlement of ₹${pAmt} recorded for ${invNumber}!\n\nDiscrepancy resolution sent to CA for review.`);
        this.updateContent();
      });
    }

    // 2. Print Draft / Invoice Action
    const printBtn = this.container.querySelector('#btn-cashier-print');
    if (printBtn) {
      printBtn.addEventListener('click', () => {
        if (!this.selectedSessionId) return;
        const selectedInvoice = invoiceModel.getInvoiceForSession(this.selectedSessionId);
        const printer = new TaxInvoicePrintModal({
          sessionId: this.selectedSessionId,
          revisionIndex: this.selectedRevisionIndex,
          // Before payment this remains a non-fiscal customer copy.
          provisional: !selectedInvoice,
          onClose: () => {}
        });
        printer.printDirect().catch(err => alert(err.message || 'Unable to print this bill.'));
      });
    }

    const browserPrintBtn = this.container.querySelector('#btn-cashier-print-browser');
    if (browserPrintBtn) {
      browserPrintBtn.addEventListener('click', () => {
        if (!this.selectedSessionId) return;
        const selectedInvoice = invoiceModel.getInvoiceForSession(this.selectedSessionId);
        const printer = new TaxInvoicePrintModal({ sessionId: this.selectedSessionId, revisionIndex: this.selectedRevisionIndex, provisional: !selectedInvoice, onClose: () => {} });
        printer.printDirect({ forceBrowser: true }).catch(err => alert(err.message || 'Unable to open browser print for this document.'));
      });
    }

    // Keep the service-charge decision on the bill-review screen.
    const reviewServiceChargeToggle = this.container.querySelector('#toggle-review-service-charge');
    if (reviewServiceChargeToggle) {
      reviewServiceChargeToggle.addEventListener('change', () => {
        const sessionId = this.selectedSessionId;
        const latest = billRevisionModel.getLatestRevisionForSession(sessionId);
        if (!latest) {
          alert('Bill revision not found. Please refresh the bill and try again.');
          return;
        }
        const includeServiceCharge = reviewServiceChargeToggle.checked;
        try {
          // Snapshot the customer's approved bill version immediately so the
          // provisional print copy and later invoice use exactly the same totals.
          billRevisionModel.createRevision({
            sessionId,
            tableNumber: latest.tableNumber,
            tableCode: latest.tableCode,
            items: latest.items || [],
            subtotal: latest.grossSales || latest.subtotal || 0,
            discountRecords: latest.discountRecords || [],
            waiterId: latest.waiterId,
            waiterName: latest.waiterName,
            tenantId: latest.tenantId || latest.tenant_id,
            correlationId: `SC-REVIEW-${sessionId}-${Date.now()}`,
            includeServiceCharge,
            billingSource: 'CASHIER'
          });
          this._serviceChargeChoices.set(sessionId, includeServiceCharge);
          this.updateContent(this.authEngine ? this.authEngine.getCurrentSession() : null);
        } catch (error) {
          alert(error.message || 'Unable to update the service charge. Please try again.');
          this.updateContent(this.authEngine ? this.authEngine.getCurrentSession() : null);
        }
      });
    }

    // Cashier discount is additive to existing waiter discounts and is calculated
    // against original gross pre-tax sales (not the already-discounted balance).
    const applyCashierDiscountBtn = this.container.querySelector('#btn-apply-cashier-discount');
    if (applyCashierDiscountBtn) {
      applyCashierDiscountBtn.addEventListener('click', () => {
        const sessionId = this.selectedSessionId;
        const latest = billRevisionModel.getLatestRevisionForSession(sessionId);
        if (!latest) return alert('Bill revision not found. Please refresh and try again.');
        const percentInput = this.container.querySelector('#cashier-discount-percent');
        const noteInput = this.container.querySelector('#cashier-discount-note');
        const percent = Number(percentInput && percentInput.value);
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
          return alert('Enter a valid discount percentage between 0 and 100.');
        }
        const gross = Number(latest.grossSales || latest.subtotal || 0);
        const cashierAmount = Math.round(gross * percent) / 100;
        const records = (latest.discountRecords || []).filter(d => d.discountType !== 'CASHIER_PERCENTAGE');
        const existingDiscounts = records.reduce((sum, d) => sum + (Number(d.discountAmount) || 0), 0);
        if (existingDiscounts + cashierAmount > gross + 0.009) {
          return alert('Total discounts cannot exceed the original pre-tax bill value.');
        }
        if (percent > 0 && cashierAmount > 0) {
          const user = this.authEngine ? this.authEngine.getCurrentSession() : null;
          records.push({
            discountType: 'CASHIER_PERCENTAGE',
            source: 'CASHIER',
            discountPercent: percent,
            discountBase: gross,
            discountAmount: cashierAmount,
            reason: (noteInput && noteInput.value || '').trim(),
            appliedById: user ? (user.employeeId || user.id || 'emp-cashier') : 'emp-cashier',
            appliedByName: user ? (user.employeeName || user.name || 'Cashier') : 'Cashier Desk',
            appliedAt: new Date().toISOString()
          });
        }
        try {
          billRevisionModel.createRevision({
            sessionId, tableNumber: latest.tableNumber, tableCode: latest.tableCode,
            items: latest.items || [], subtotal: gross, discountRecords: records,
            waiterId: latest.waiterId, waiterName: latest.waiterName,
            tenantId: latest.tenantId || latest.tenant_id,
            correlationId: `CASHIER-DISCOUNT-${sessionId}-${Date.now()}`,
            includeServiceCharge: this._serviceChargeChoices.has(sessionId)
              ? this._serviceChargeChoices.get(sessionId)
              : resolveIncludeServiceCharge(latest),
            billingSource: 'CASHIER'
          });
          this.updateContent(this.authEngine ? this.authEngine.getCurrentSession() : null);
        } catch (error) {
          alert(error.message || 'Unable to apply cashier discount.');
        }
      });
    }

    // Generate the official invoice only after customer approval of the reviewed bill.
    const issueInvBtn = this.container.querySelector('#btn-cashier-issue-inv');
    if (issueInvBtn) {
      issueInvBtn.addEventListener('click', async () => {
        if (!this.selectedSessionId) return;
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        const cashierId = sessionUser ? (sessionUser.employeeId || sessionUser.id || 'emp-cashier') : 'emp-cashier';
        const cashierName = sessionUser ? (sessionUser.employeeName || sessionUser.name || 'Cashier') : 'Cashier Desk';
        const latest = billRevisionModel.getLatestRevisionForSession(this.selectedSessionId);
        const includeServiceCharge = this._serviceChargeChoices.has(this.selectedSessionId)
          ? this._serviceChargeChoices.get(this.selectedSessionId)
          : resolveIncludeServiceCharge(latest);
        const dg = invoiceModel._getDataGateway();
        const isLanAuth = Boolean(dg && dg.lanAuthoritative
          && dg.cloudAdapter && typeof dg.cloudAdapter._request === 'function');
        issueInvBtn.disabled = true;
        try {
          if (!latest) throw new Error('Bill revision not found. Please refresh the bill before issuing.');
          if (isLanAuth) {
            const tenant = tenantModel.getPrimaryTenant() || {};
            const tenantId = tenant.tenantId || 'tenant_h0qc7wf';
            const serverRes = await dg.cloudAdapter._request('POST', '/api/invoices', {
              sessionId: this.selectedSessionId,
              discountRecords: Array.isArray(latest.discountRecords) ? latest.discountRecords : [],
              includeServiceCharge
            });
            await Promise.all([
              dg.getCollection('invoices', tenantId).catch(() => null),
              dg.getCollection('bill_revisions', tenantId).catch(() => null)
            ]);
            alert(formatIssuedInvoicePopupMessage(serverRes));
          } else {
            const issued = invoiceModel.issueInvoice({ sessionId: this.selectedSessionId, revisionId: latest.id, cashierId, cashierName });
            const fallbackPayable = issued && issued.split
              ? Number(issued.grandTotalPayable ?? calculateCeilingRoundOff(issued.combinedGrandTotal || 0).grandTotalPayable)
              : Number(issued?.grandTotalPayable ?? calculateCeilingRoundOff(issued?.grandTotal || 0).grandTotalPayable);
            alert(issued && issued.split
              ? `Official invoices generated: Food GST ${issued.invoiceNumber} + Bar VAT ${issued.barInvoiceNumber}. Combined payable ₹${fallbackPayable.toFixed(2)}.`
              : `Official tax invoice ${issued.invoiceNumber} generated. Payable ₹${fallbackPayable.toFixed(2)}.`);
          }
          this._serviceChargeChoices.delete(this.selectedSessionId);
          this.updateContent(sessionUser);
        } catch (error) {
          alert(error.message || 'Unable to generate invoice. Please try again.');
        } finally {
          issueInvBtn.disabled = false;
        }
      });
    }

    // 4. Record Payment Action
    const markPaidBtn = this.container.querySelector('#btn-cashier-mark-paid');
    if (markPaidBtn) {
      markPaidBtn.addEventListener('click', () => {
        if (!this.selectedSessionId) return;
        this.openPaymentModal(this.selectedSessionId);
      });
    }
  }

  openAuditTrailModal(sessionId) {
    const logs = sessionAuditModel.getAuditLogsForSession(sessionId);
    const proj = sessionProjectionService.getSessionProjection(sessionId);

    const modalEl = document.createElement('div');
    modalEl.className = 'lock-screen-overlay animate-fade-in';
    modalEl.style.zIndex = '99999';
    modalEl.style.display = 'flex';
    modalEl.style.alignItems = 'center';
    modalEl.style.justifyContent = 'center';

    modalEl.innerHTML = `
      <div class="card animate-fade-in" style="max-width:680px; width:92%; max-height:85vh; display:flex; flex-direction:column; padding:24px; background:var(--bg-surface-1); border:1px solid var(--border-subtle); box-shadow:var(--shadow-xl); border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--border-subtle); padding-bottom:12px;">
          <div>
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">CA AUDIT TRAIL LOG</div>
            <h3 style="font-size:1.3rem; margin:2px 0 0; font-weight:800;">${this.getCashierTableLabel(proj)} • Session ${sessionId}</h3>
          </div>
          <button id="btn-close-audit-modal" class="btn-secondary" style="padding:4px 10px; cursor:pointer;">✕</button>
        </div>

        <div style="flex:1; overflow-y:auto; padding-right:8px;">
          ${logs.length > 0 ? `
            <div style="display:flex; flex-direction:column; gap:12px;">
              ${logs.map(log => `
                <div style="background:var(--bg-surface-2); padding:10px 14px; border-radius:6px; border-left:4px solid var(--accent-primary);">
                  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                    <span class="badge badge-info" style="font-size:0.7rem; font-weight:800;">${log.eventType}</span>
                    <span style="font-size:0.75rem; color:var(--text-muted);">${new Date(log.timestamp).toLocaleTimeString()}</span>
                  </div>
                  <div style="font-size:0.85rem; font-weight:700; color:var(--text-primary);">${log.description}</div>
                  <div style="font-size:0.75rem; color:var(--text-secondary); margin-top:2px;">
                    Actor: <strong>${log.actorName}</strong> (${log.actorRole}) • Event ID: <code style="font-size:0.7rem;">${log.eventId}</code>
                  </div>
                </div>
              `).join('')}
            </div>
          ` : `
            <div style="text-align:center; padding:30px; color:var(--text-muted);">
              No audit log entries recorded for this session yet.
            </div>
          `}
        </div>
      </div>
    `;

    const closeBtn = modalEl.querySelector('#btn-close-audit-modal');
    if (closeBtn) closeBtn.addEventListener('click', () => modalEl.remove());

    const mount = this.container.querySelector('#cashier-modal-mount');
    if (mount) mount.appendChild(modalEl);
  }

  openPaymentModal(sessionId) {
    const proj = sessionProjectionService.getSessionProjection(sessionId);
    const revisions = billRevisionModel.getRevisionsForSession(sessionId);
    const latestRev = revisions.length > 0 ? revisions[revisions.length - 1] : null;
    const invoice = invoiceModel.getInvoiceForSession(sessionId);
    const sessionInvoices = typeof invoiceModel.getAllInvoicesForSession === 'function'
      ? invoiceModel.getAllInvoicesForSession(sessionId)
      : (invoice ? [invoice] : []);
    const foodInvoice = sessionInvoices.find(row => String(row.billClass || row.bill_class || '').toUpperCase() === 'FOOD');
    const barInvoice = sessionInvoices.find(row => String(row.billClass || row.bill_class || '').toUpperCase() === 'BAR');
    const splitInvoiceTotal = foodInvoice && barInvoice
      ? Math.round((Number(foodInvoice.grandTotal ?? foodInvoice.grand_total ?? 0)
        + Number(barInvoice.grandTotal ?? barInvoice.grand_total ?? 0)) * 100) / 100
      : null;

    // The saved bill revision is the session-level authority. A mixed bill's
    // FOOD and BAR invoice totals are fiscal slices, never the whole amount due.
    const revisionBillTotal = latestRev
      ? Number(latestRev.grandTotal ?? latestRev.grand_total)
      : NaN;
    const rawBillTotal = Number.isFinite(revisionBillTotal)
      ? revisionBillTotal
      : Number((invoice && invoice.combinedGrandTotal)
        || splitInvoiceTotal
        || (invoice ? (invoice.grandTotal ?? invoice.grand_total) : (proj ? proj.grandTotal : 0)));
    const settlementInvoice = sessionInvoices.find(row =>
      Number(row.settlementGrandTotalPayable ?? row.settlement_grand_total_payable) > 0) || invoice;
    const invoiceSettlementPayable = Number(settlementInvoice
      && (settlementInvoice.settlementGrandTotalPayable ?? settlementInvoice.settlement_grand_total_payable));
    const revisionSettlementPayable = Number(latestRev && (latestRev.grandTotalPayable ?? latestRev.grand_total_payable));
    const hasMixedInvoices = Boolean(foodInvoice && barInvoice);
    // Split fiscal invoices are section-level amounts. Resolve a mixed bill
    // from the approved session revision (or sum both fiscal slices), never
    // from a single invoice's grandTotalPayable.
    const rounding = Number.isFinite(revisionSettlementPayable) && revisionSettlementPayable > 0
      ? {
          billTotalBeforeRounding: Number(latestRev.billTotalBeforeRounding ?? latestRev.bill_total_before_rounding ?? rawBillTotal),
          roundOffAmount: Number(latestRev.roundOffAmount ?? latestRev.round_off_amount
            ?? (revisionSettlementPayable - Number(latestRev.billTotalBeforeRounding ?? latestRev.bill_total_before_rounding ?? rawBillTotal))),
          grandTotalPayable: revisionSettlementPayable
        }
      : hasMixedInvoices
        ? calculateCeilingRoundOff(splitInvoiceTotal)
        : Number.isFinite(invoiceSettlementPayable) && invoiceSettlementPayable > 0
          ? {
              billTotalBeforeRounding: Number(settlementInvoice.settlementBillTotalBeforeRounding ?? settlementInvoice.settlement_bill_total_before_rounding
                ?? settlementInvoice.billTotalBeforeRounding ?? settlementInvoice.bill_total_before_rounding ?? rawBillTotal),
              roundOffAmount: Number(settlementInvoice.settlementRoundOffAmount ?? settlementInvoice.settlement_round_off_amount
                ?? settlementInvoice.roundOffAmount ?? settlementInvoice.round_off_amount ?? 0),
              grandTotalPayable: invoiceSettlementPayable
            }
          : calculateCeilingRoundOff(rawBillTotal);
    const billTotal = rounding.grandTotalPayable;
    const tenantForSettlement = tenantModel.getPrimaryTenant() || {};
    const tenantIdForSettlement = tenantForSettlement.tenantId || 'tenant_h0qc7wf';
    const previouslyCollected = paymentModel.getPaymentsForSession(sessionId, tenantIdForSettlement)
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);
    const previouslyWaived = commercialWaiverModel.getTotalForSession(sessionId, tenantIdForSettlement);
    let amount = Math.max(0, Math.round((billTotal - previouslyCollected - previouslyWaived) * 100) / 100);

    // Keep invoice issuance until confirmation so the cashier can waive the
    // optional charge before an immutable fiscal document is created.
    const sessionInvoiceNumbers = sessionInvoices.map(row => row.invoiceNumber || row.invoice_number).filter(Boolean);
    let invoiceNo = sessionInvoiceNumbers.length
      ? sessionInvoiceNumbers.join(' + ')
      : (latestRev ? latestRev.invoiceNumber : null);
    let barInvoiceNo = null;

    const tableNo = proj ? proj.tableNumber : (latestRev ? latestRev.tableNumber : 1);
    const tableLabel = this.getCashierTableLabel(proj,latestRev);

    const modalEl = document.createElement('div');
    modalEl.className = 'lock-screen-overlay animate-fade-in';
    modalEl.style.zIndex = '99999';
    modalEl.style.display = 'flex';
    modalEl.style.alignItems = 'center';
    modalEl.style.justifyContent = 'center';

    modalEl.innerHTML = `
      <div class="card animate-fade-in" style="max-width:480px; width:92%; padding:24px; background:var(--bg-surface-1); border:1px solid var(--border-subtle); box-shadow:var(--shadow-xl); border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--border-subtle); padding-bottom:12px;">
          <div>
            <div style="font-size:0.75rem; color:var(--text-muted); font-weight:700; text-transform:uppercase;">RECORD PAYMENT SETTLEMENT</div>
            <h3 id="payment-modal-title" style="font-size:1.3rem; margin:2px 0 0; font-weight:800;">${tableLabel} • ${invoiceNo ? 'Invoice ' + invoiceNo + (barInvoiceNo ? ' + ' + barInvoiceNo : '') : 'Invoice pending'}</h3>
          </div>
          <button id="btn-close-pay-modal" class="btn-secondary" style="padding:4px 10px; cursor:pointer;">✕</button>
        </div>

        <div style="margin-bottom:12px; background:var(--bg-surface-2); padding:12px; border-radius:6px; text-align:center;">
          <div style="font-size:0.85rem; color:var(--text-muted);">Amount Due:</div>
          <div id="payment-amount-due" style="font-size:2rem; font-weight:800; color:var(--accent-primary);">₹${amount.toFixed(2)}</div>
          ${rounding.roundOffAmount > 0 ? `<div style="font-size:0.74rem; color:var(--text-secondary); margin-top:4px;">Bill Total: ₹${rounding.billTotalBeforeRounding.toFixed(2)} + Round Off: +₹${rounding.roundOffAmount.toFixed(2)} = Payable: ₹${rounding.grandTotalPayable.toFixed(2)}</div>` : ''}
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; margin-bottom:14px; padding:10px 12px; background:var(--bg-surface-2); border:1px solid var(--border-subtle); border-radius:8px;">
          <div><div style="font-weight:800; font-size:0.9rem;">Split payment</div><div style="font-size:0.75rem; color:var(--text-muted);">Accept this bill through more than one method</div></div>
          <label style="display:flex; align-items:center; gap:8px; font-size:0.82rem; font-weight:800; cursor:pointer;"><input id="toggle-split-payment" type="checkbox" style="width:18px; height:18px; accent-color:var(--accent-primary);" /> Enable</label>
        </div>
        <div id="single-payment-panel">
          <div style="margin-bottom:12px;">
            <label style="font-size:0.85rem;font-weight:700;display:block;margin-bottom:5px;">Amount actually received (₹)</label>
            <input id="input-payment-amount" class="input-field w-full" type="number" min="0.01" max="${amount.toFixed(2)}" step="0.01" value="${amount.toFixed(2)}" style="padding:10px;font-size:1rem;" />
            <div style="font-size:.72rem;color:var(--text-muted);margin-top:4px;">Partial payments are allowed. Any unpaid balance remains outstanding unless separately waived below.</div>
          </div>
          <div style="margin-bottom:16px;">
            <label style="font-size:0.85rem; font-weight:700; display:block; margin-bottom:8px;">Select Payment Method:</label>
            <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:10px;">
              <button class="btn-pay-method active" data-method="UPI" style="padding:12px 8px; font-weight:700; border-radius:8px; border:2px solid var(--accent-primary); background:var(--bg-surface-2); cursor:pointer;">📱 UPI / QR</button>
              <button class="btn-pay-method" data-method="CASH" style="padding:12px 8px; font-weight:700; border-radius:8px; border:2px solid var(--border-subtle); background:var(--bg-surface-2); cursor:pointer;">💵 Cash</button>
              <button class="btn-pay-method" data-method="CARD" style="padding:12px 8px; font-weight:700; border-radius:8px; border:2px solid var(--border-subtle); background:var(--bg-surface-2); cursor:pointer;">💳 Card</button>
            </div>
          </div>
          <div style="margin-bottom:20px;">
            <label style="font-size:0.85rem; font-weight:700; display:block; margin-bottom:4px;">Reference No. / Notes (Optional):</label>
            <input type="text" id="input-pay-ref" class="input-field w-full" placeholder="e.g. UPI Ref # 984729103" style="padding:10px; font-size:0.9rem;" />
          </div>
        </div>
        <div id="split-payment-panel" style="display:none; margin-bottom:18px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;"><label style="font-size:0.85rem; font-weight:800;">Payment breakdown</label><button type="button" id="btn-add-split-payment" class="btn-secondary" style="padding:6px 10px; font-size:0.78rem; font-weight:800;">＋ Add method</button></div>
          <div id="split-payment-rows" style="display:flex; flex-direction:column; gap:10px;"></div>
          <div style="margin-top:12px; padding:12px; border-radius:8px; background:var(--bg-surface-2); border:1px solid var(--border-subtle);">
            <div style="display:flex; justify-content:space-between; font-size:0.85rem;"><span>Allocated</span><strong id="split-payment-allocated">₹0.00</strong></div>
            <div style="display:flex; justify-content:space-between; font-size:0.85rem; margin-top:5px;"><span>Remaining</span><strong id="split-payment-remaining">₹${amount.toFixed(2)}</strong></div>
          </div>
        </div>

        ${invoiceNo ? `
          <div style="margin:14px 0;padding:12px;border:1px solid var(--status-warning);border-radius:8px;background:var(--bg-surface-2);">
            <label style="display:flex;align-items:center;gap:8px;font-weight:800;font-size:.88rem;">
              <input id="toggle-commercial-waiver" type="checkbox" style="width:18px;height:18px;" />
              Waive the remaining balance after this payment
            </label>
            <div style="font-size:.73rem;color:var(--text-muted);margin:5px 0;">Commercial settlement only. Original Food / Liquor invoices and GST / VAT remain unchanged.</div>
            <div id="commercial-waiver-fields" style="display:none;margin-top:9px;">
              <label style="display:block;font-size:.8rem;margin-bottom:5px;">Mandatory waiver reason</label>
              <textarea id="commercial-waiver-reason" class="input-field" rows="2" placeholder="Explain why the remaining amount is being waived" style="width:100%;padding:9px;"></textarea>
              <div id="commercial-waiver-amount" style="font-size:.78rem;font-weight:800;margin-top:5px;">Waiver amount: ₹0.00</div>
            </div>
          </div>
          <div style="margin:14px 0;padding:12px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--bg-surface-2);">
            <div style="font-weight:800;margin-bottom:6px;">Complimentary / No payment collected</div>
            <label style="display:block;font-size:.8rem;margin-bottom:5px;">Reason (required)</label>
            <select id="complimentary-reason" class="input-field" style="width:100%;padding:9px;">
              <option value="">Select reason…</option><option>Owner / Partner</option><option>Management</option><option>VIP / Special Guest</option><option>Staff Meal</option><option>Promotional / Business Courtesy</option><option>Other</option>
            </select>
            <input id="complimentary-other-reason" class="input-field" placeholder="Specify reason" style="display:none;width:100%;padding:9px;margin-top:7px;" />
            <button id="btn-confirm-complimentary" class="btn-secondary w-full" style="margin-top:9px;padding:10px;font-weight:800;">Mark Complimentary · ₹${amount.toFixed(2)}</button>
            <div style="font-size:.72rem;color:var(--text-muted);margin-top:6px;">Bill and tax invoice value remain unchanged. No payment or cash-register entry is created.</div>
          </div>` : ''}
        <button id="btn-confirm-payment-final" class="btn-primary w-full" style="padding:12px; font-weight:800; font-size:1.05rem; background:var(--status-success); color:#000; cursor:pointer;">
          ✅ Confirm Payment Settlement (₹${amount.toFixed(2)})
        </button>
      </div>
    `;

    let selectedMethod = 'UPI';
    let splitMode = false;
    const singleAmountInput = modalEl.querySelector('#input-payment-amount');
    const waiverToggle = modalEl.querySelector('#toggle-commercial-waiver');
    const waiverFields = modalEl.querySelector('#commercial-waiver-fields');
    const waiverReasonInput = modalEl.querySelector('#commercial-waiver-reason');
    const paymentAmount = () => splitMode
      ? Math.round(splitEntries.reduce((sum, entry) => sum + (Number.isFinite(entry.amount) ? entry.amount : 0), 0) * 100) / 100
      : Math.round((Number(singleAmountInput && singleAmountInput.value) || 0) * 100) / 100;
    const updateWaiverSummary = () => {
      const waiverAmount = Math.max(0, Math.round((amount - paymentAmount()) * 100) / 100);
      const label = modalEl.querySelector('#commercial-waiver-amount');
      if (label) label.textContent = 'Waiver amount: ' + moneyText(waiverAmount);
      if (waiverToggle && waiverToggle.checked && waiverAmount <= 0) {
        confirmPaymentBtn.disabled = true;
        confirmPaymentBtn.style.opacity = '0.55';
      } else if (confirmPaymentBtn) {
        const currentPayment = paymentAmount();
        const validPayment = currentPayment > 0 && currentPayment <= amount + 0.01;
        confirmPaymentBtn.disabled = !validPayment;
        confirmPaymentBtn.style.opacity = validPayment ? '1' : '0.55';
      }
    };
    if (waiverToggle) waiverToggle.addEventListener('change', () => {
      waiverFields.style.display = waiverToggle.checked ? 'block' : 'none';
      updateWaiverSummary();
    });
    if (singleAmountInput) singleAmountInput.addEventListener('input', () => {
      const value = paymentAmount();
      confirmPaymentBtn.disabled = !(value > 0 && value <= amount + 0.01);
      confirmPaymentBtn.textContent = '✅ Confirm Payment (' + moneyText(value) + ')';
      updateWaiverSummary();
    });
    let splitEntries = [{ paymentMethod: 'UPI', amount: Number(amount.toFixed(2)), referenceNo: '' }];
    const methodBtns = modalEl.querySelectorAll('.btn-pay-method');
    methodBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        methodBtns.forEach(b => { b.style.borderColor = 'var(--border-subtle)'; b.classList.remove('active'); });
        btn.style.borderColor = 'var(--accent-primary)';
        btn.classList.add('active');
        selectedMethod = btn.dataset.method;
      });
    });

    const splitToggle = modalEl.querySelector('#toggle-split-payment');
    const singlePanel = modalEl.querySelector('#single-payment-panel');
    const splitPanel = modalEl.querySelector('#split-payment-panel');
    const confirmPaymentBtn = modalEl.querySelector('#btn-confirm-payment-final');
    const moneyText = value => '₹' + Number(value || 0).toFixed(2);
    const renderSplitRows = () => {
      const rows = modalEl.querySelector('#split-payment-rows');
      rows.innerHTML = splitEntries.map((entry, index) => `
        <div data-split-row="${index}" style="padding:10px; border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-surface-2);">
          <div style="display:flex; gap:8px; align-items:center; margin-bottom:8px;">
            <select class="input-field split-payment-method" data-index="${index}" style="flex:1; padding:8px; font-size:0.85rem;">
              <option value="UPI" ${entry.paymentMethod === 'UPI' ? 'selected' : ''}>📱 UPI / QR</option>
              <option value="CASH" ${entry.paymentMethod === 'CASH' ? 'selected' : ''}>💵 Cash</option>
              <option value="CARD" ${entry.paymentMethod === 'CARD' ? 'selected' : ''}>💳 Card</option>
            </select>
            <button type="button" class="btn-remove-split-payment" data-index="${index}" ${splitEntries.length === 1 ? 'disabled' : ''} style="padding:6px 9px; border:1px solid var(--border-subtle); border-radius:6px; background:transparent; color:var(--text-secondary);">✕</button>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
            <input class="input-field split-payment-amount" data-index="${index}" type="number" min="0.01" step="0.01" value="${entry.amount}" placeholder="Amount" style="padding:9px; min-width:0;" />
            <input class="input-field split-payment-reference" data-index="${index}" type="text" value="${entry.referenceNo || ''}" placeholder="Reference (optional)" style="padding:9px; min-width:0;" />
          </div>
        </div>`).join('');
      rows.querySelectorAll('.split-payment-method').forEach(el => el.addEventListener('change', () => { splitEntries[Number(el.dataset.index)].paymentMethod = el.value; updateSplitSummary(); }));
      rows.querySelectorAll('.split-payment-amount').forEach(el => el.addEventListener('input', () => { splitEntries[Number(el.dataset.index)].amount = Number(el.value); updateSplitSummary(); }));
      rows.querySelectorAll('.split-payment-reference').forEach(el => el.addEventListener('input', () => { splitEntries[Number(el.dataset.index)].referenceNo = el.value; }));
      rows.querySelectorAll('.btn-remove-split-payment').forEach(el => el.addEventListener('click', () => {
        if (splitEntries.length <= 1) return;
        splitEntries.splice(Number(el.dataset.index), 1); renderSplitRows(); updateSplitSummary();
      }));
    };
    const updateSplitSummary = () => {
      const allocated = splitEntries.reduce((sum, entry) => sum + (Number.isFinite(entry.amount) ? entry.amount : 0), 0);
      const remaining = Math.round((amount - allocated) * 100) / 100;
      modalEl.querySelector('#split-payment-allocated').textContent = moneyText(allocated);
      const remainingEl = modalEl.querySelector('#split-payment-remaining');
      remainingEl.textContent = moneyText(Math.abs(remaining) < 0.005 ? 0 : remaining);
      remainingEl.style.color = Math.abs(remaining) < 0.005 ? 'var(--status-success)' : (remaining < 0 ? 'var(--status-danger)' : 'var(--status-warning)');
      const valid = splitEntries.length > 0 && splitEntries.every(e => ['UPI', 'CASH', 'CARD'].includes(e.paymentMethod) && Number.isFinite(e.amount) && e.amount > 0) && allocated <= amount + 0.01;
      confirmPaymentBtn.disabled = !valid;
      confirmPaymentBtn.style.opacity = valid ? '1' : '0.55';
      confirmPaymentBtn.textContent = valid ? `✅ Confirm Split Payment (${moneyText(allocated)})` : `Allocation cannot exceed bill total (${moneyText(amount)})`;
      updateWaiverSummary();
    };
    modalEl.querySelector('#btn-add-split-payment').addEventListener('click', () => {
      const allocated = splitEntries.reduce((sum, entry) => sum + (Number.isFinite(entry.amount) ? entry.amount : 0), 0);
      splitEntries.push({ paymentMethod: 'CASH', amount: Math.max(0, Math.round((amount - allocated) * 100) / 100), referenceNo: '' });
      renderSplitRows(); updateSplitSummary();
    });
    splitToggle.addEventListener('change', () => {
      splitMode = splitToggle.checked;
      singlePanel.style.display = splitMode ? 'none' : 'block';
      splitPanel.style.display = splitMode ? 'block' : 'none';
      if (splitMode) {
        splitEntries = [{ paymentMethod: selectedMethod, amount: Number(amount.toFixed(2)), referenceNo: '' }];
        renderSplitRows(); updateSplitSummary();
      } else {
        const value = paymentAmount();
        confirmPaymentBtn.disabled = !(value > 0 && value <= amount + 0.01);
        confirmPaymentBtn.style.opacity = confirmPaymentBtn.disabled ? '0.55' : '1';
        confirmPaymentBtn.textContent = `✅ Confirm Payment (${moneyText(value)})`;
        updateWaiverSummary();
      }
    });

    const compReason = modalEl.querySelector('#complimentary-reason');
    const compOther = modalEl.querySelector('#complimentary-other-reason');
    if (compReason) compReason.addEventListener('change', () => {
      if (compOther) compOther.style.display = compReason.value === 'Other' ? 'block' : 'none';
    });
    const compBtn = modalEl.querySelector('#btn-confirm-complimentary');
    if (compBtn) compBtn.addEventListener('click', async () => {
      let reason = compReason && compReason.value;
      if (!reason) return alert('Select a complimentary reason.');
      if (reason === 'Other') reason = (compOther && compOther.value || '').trim();
      if (!reason) return alert('Specify the complimentary reason.');
      const user = this.authEngine ? this.authEngine.getCurrentSession() : null;
      const actorId = user ? (user.employeeId || user.id) : null;
      const actorName = user ? (user.employeeName || user.name) : null;
      if (!actorId || !actorName) return alert('A signed-in cashier identity is required.');
      const dg = (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform)
        ? window.__APP__.platform.dataGateway
        : null;
      const isLan = Boolean(dg && dg.cloudAdapter && typeof dg.cloudAdapter._request === 'function');
      if (isLan) {
        const includeServiceCharge = this._serviceChargeChoices.has(sessionId)
          ? this._serviceChargeChoices.get(sessionId)
          : resolveIncludeServiceCharge(latestRev);
        const discountRecords = (latestRev && Array.isArray(latestRev.discountRecords)) ? latestRev.discountRecords : [];
        const storageKey = `anchor_cashier_pending_settle_${sessionId}`;
        const sig = JSON.stringify({ sessionId, settlementType: 'COMPLIMENTARY', complimentaryReason: reason, discountRecords, includeServiceCharge });
        let idempotencyKey = null;
        try {
          const raw = localStorage.getItem(storageKey);
          const saved = raw ? JSON.parse(raw) : null;
          if (saved && saved.signature === sig && saved.idempotencyKey) idempotencyKey = saved.idempotencyKey;
        } catch (_) {}
        if (!idempotencyKey) {
          const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          idempotencyKey = `settle_${rand}`;
          try { localStorage.setItem(storageKey, JSON.stringify({ idempotencyKey, signature: sig })); } catch (_) {}
        }
        compBtn.disabled = true;
        try {
          await dg.cloudAdapter._request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/settle`, {
            idempotencyKey,
            settlementType: 'COMPLIMENTARY',
            entries: [],
            complimentaryReason: reason,
            discountRecords,
            includeServiceCharge,
            closeSession: false
          });
          try { localStorage.removeItem(storageKey); } catch (_) {}
          await Promise.all([
            dg.getCollection('table_sessions', tenantIdForSettlement).catch(() => null),
            dg.getCollection('bill_revisions', tenantIdForSettlement).catch(() => null),
            dg.getCollection('invoices', tenantIdForSettlement).catch(() => null),
            dg.getCollection('payments', tenantIdForSettlement).catch(() => null),
            dg.getCollection('commercial_waivers', tenantIdForSettlement).catch(() => null)
          ]);
          tableStateMachine.transitionTableState(tableNo, PhysicalTableStates.PAID_CLEARING);
          platformEventBus.publish('table:state:changed', { tableNumber: tableNo, newState: PhysicalTableStates.PAID_CLEARING, sessionId });
          alert('Complimentary settlement recorded. The invoice value is preserved; no payment was recorded.');
          modalEl.remove();
          this.updateContent(user);
        } catch (error) {
          compBtn.disabled = false;
          alert(error.message || 'Unable to record complimentary settlement.');
        }
        return;
      }
      try {
        const tenant = tenantModel.getPrimaryTenant() || {};
        const settled = billRevisionModel.markRevisionComplimentary(sessionId, { reason, actorId, actorName, tenantId: tenant.tenantId });
        sessionAuditModel.logEvent({
          sessionId, tableNumber: tableNo, eventType: 'COMPLIMENTARY_SETTLED',
          actorId, actorName, actorRole: 'CASHIER',
          description: 'Bill marked complimentary; no payment collected',
          metadata: { reason, amount: Number(settled.complimentaryAmount || amount), invoiceNumber: invoiceNo },
          tenantId: tenant.tenantId
        });
        sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.PAYMENT_RECEIVED);
        sessionModel.updateSession(sessionId, { billStatus: 'PAID', paymentStatus: 'SETTLED', settlementType: 'COMPLIMENTARY', complimentaryAmount: amount, amountCollected: 0 });
        tableStateMachine.transitionTableState(tableNo, PhysicalTableStates.PAID_CLEARING);
        platformEventBus.publish('table:state:changed', { tableNumber: tableNo, newState: PhysicalTableStates.PAID_CLEARING, sessionId });
        alert('Complimentary settlement recorded. The invoice value is preserved; no payment was recorded.');
        modalEl.remove();
        this.updateContent(user);
      } catch (error) {
        alert(error.message || 'Unable to record complimentary settlement.');
      }
    });

    const closeBtn = modalEl.querySelector('#btn-close-pay-modal');
    if (closeBtn) closeBtn.addEventListener('click', () => modalEl.remove());

    const confirmBtn = modalEl.querySelector('#btn-confirm-payment-final');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async () => {
        const refNo = splitMode ? '' : modalEl.querySelector('#input-pay-ref').value;
        const sessionUser = this.authEngine ? this.authEngine.getCurrentSession() : null;
        const cashierId = sessionUser ? (sessionUser.employeeId || sessionUser.id || 'emp-cashier') : 'emp-cashier';
        const cashierName = sessionUser ? (sessionUser.employeeName || sessionUser.name || 'Cashier') : 'Cashier Desk';
        const dg = (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform)
          ? window.__APP__.platform.dataGateway
          : null;
        const isLan = Boolean(dg && dg.cloudAdapter && typeof dg.cloudAdapter._request === 'function');
        const waiveRemainingEarly = Boolean(waiverToggle && waiverToggle.checked);

        if (isLan) {
          const waiverReason = String(waiverReasonInput && waiverReasonInput.value || '').trim();
          if (waiveRemainingEarly && !waiverReason) {
            alert('A reason is required to waive the remaining balance.');
            return;
          }
          let entries;
          try {
            const collectedNow = paymentAmount();
            if (waiveRemainingEarly && (!Number.isFinite(collectedNow) || collectedNow < 0)) {
              throw new Error('Enter a valid collected amount (0 or greater) when waiving balance.');
            }
            if (!waiveRemainingEarly && (!Number.isFinite(collectedNow) || collectedNow <= 0)) {
              throw new Error('Enter a valid payment amount greater than zero.');
            }
            if (waiveRemainingEarly && collectedNow === 0) {
              entries = [];
            } else {
              entries = splitMode
                ? splitEntries.map(e => ({
                    paymentMethod: String(e.paymentMethod || '').toUpperCase(),
                    amount: Math.round((Number(e.amount) || 0) * 100) / 100,
                    referenceNo: String(e.referenceNo || '').trim()
                  }))
                : [{
                    paymentMethod: String(selectedMethod || 'CASH').toUpperCase(),
                    amount: Math.round(collectedNow * 100) / 100,
                    referenceNo: String(refNo || '').trim()
                  }];
              if (!entries.length || entries.some(e => !['CASH', 'UPI', 'CARD'].includes(e.paymentMethod) || !Number.isFinite(e.amount) || e.amount <= 0)) {
                throw new Error('Each payment tender must have a valid method and amount greater than zero.');
              }
            }
          } catch (error) {
            alert(error.message || 'Invalid payment details.');
            return;
          }

          const includeServiceCharge = this._serviceChargeChoices.has(sessionId)
            ? this._serviceChargeChoices.get(sessionId)
            : resolveIncludeServiceCharge(latestRev);
          const openReg = cashRegisterModel.getCurrentRegister(tenantIdForSettlement, 'CASHIER-01', 'RESTAURANT')
            || cashRegisterModel.getCurrentRegister(tenantIdForSettlement, null, 'RESTAURANT');
          const registerId = openReg ? (openReg.id || openReg.registerId || openReg.register_id || null) : null;
          const discountRecords = (latestRev && Array.isArray(latestRev.discountRecords)) ? latestRev.discountRecords : [];
          const settlementType = waiveRemainingEarly ? 'SETTLED_WITH_WAIVER' : 'STANDARD';
          const waiverPayload = waiveRemainingEarly ? { waiveRemaining: true, reason: waiverReason } : null;

          const storageKey = `anchor_cashier_pending_settle_${sessionId}`;
          const sig = JSON.stringify({ sessionId, settlementType, entries, waiverPayload, discountRecords, includeServiceCharge, registerId });
          let idempotencyKey = null;
          try {
            const raw = localStorage.getItem(storageKey);
            const saved = raw ? JSON.parse(raw) : null;
            if (saved && saved.signature === sig && saved.idempotencyKey) {
              idempotencyKey = saved.idempotencyKey;
            }
          } catch (_) {}
          if (!idempotencyKey) {
            const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            idempotencyKey = `settle_${rand}`;
            try { localStorage.setItem(storageKey, JSON.stringify({ idempotencyKey, signature: sig })); } catch (_) {}
          }

          confirmBtn.disabled = true;
          try {
            const settled = await dg.cloudAdapter._request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/settle`, {
              idempotencyKey,
              settlementType,
              entries,
              waiver: waiverPayload,
              discountRecords,
              includeServiceCharge,
              closeSession: false,
              registerId
            });
            try { localStorage.removeItem(storageKey); } catch (_) {}

            await Promise.all([
              dg.getCollection('table_sessions', tenantIdForSettlement).catch(() => null),
              dg.getCollection('bill_revisions', tenantIdForSettlement).catch(() => null),
              dg.getCollection('invoices', tenantIdForSettlement).catch(() => null),
              dg.getCollection('payments', tenantIdForSettlement).catch(() => null),
              dg.getCollection('commercial_waivers', tenantIdForSettlement).catch(() => null),
              dg.getCollection('cash_registers', tenantIdForSettlement).catch(() => null),
              dg.getCollection('register_transactions', tenantIdForSettlement).catch(() => null)
            ]);

            tableStateMachine.transitionTableState(tableNo, PhysicalTableStates.PAID_CLEARING);
            platformEventBus.publish('table:state:changed', { tableNumber: tableNo, newState: PhysicalTableStates.PAID_CLEARING, sessionId });

            const invList = Array.isArray(settled.invoices) ? settled.invoices.map(i => i.invoiceNumber).filter(Boolean).join(' + ') : (invoiceNo || '—');
            const rp = settled.receiptPrint;
            let printNote = '';
            if (rp) {
              if (rp.fallbackToBrowser) {
                printNote = ` Receipt fallback to browser (${rp.reason || 'printer/agent unavailable'}).`;
              } else if (Array.isArray(rp.jobs) && rp.jobs.length > 0) {
                printNote = ` Receipt job queued (${rp.jobs.length}) for cashier printer.`;
              }
            }
            const waivedNote = Number(settled.waivedAmount || 0) > 0 ? ` Waived: ₹${Number(settled.waivedAmount).toFixed(2)}.` : '';
            alert(`Settlement recorded (${settled.settlementId || 'OK'}) for ${tableLabel}. Payable: ₹${Number(settled.grandTotalPayable || 0).toFixed(2)}.${waivedNote} Invoice(s): ${invList}.${printNote}`);
            modalEl.remove();
            this.updateContent(sessionUser);
            return;
          } catch (error) {
            confirmBtn.disabled = false;
            alert(error.message || 'Unable to settle bill on server. Please verify the payable amount and try again.');
            return;
          }
        }

        try {
          if (!invoiceNo) {
            throw new Error('Generate the invoice from bill review before recording payment.');
          }
        } catch (error) {
          alert(error.message || 'Unable to prepare the invoice. Please try again.');
          return;
        }

        let paymentRecords;
        try {
          const collectedNow = paymentAmount();
          if (!Number.isFinite(collectedNow) || collectedNow <= 0 || collectedNow > amount + 0.01) {
            throw new Error('Enter a valid payment amount that does not exceed the amount due.');
          }
          const waiveRemaining = Boolean(waiverToggle && waiverToggle.checked);
          const waiverAmount = Math.max(0, Math.round((amount - collectedNow) * 100) / 100);
          const waiverReason = String(waiverReasonInput && waiverReasonInput.value || '').trim();
          if (waiveRemaining && waiverAmount <= 0) throw new Error('There is no remaining balance to waive.');
          if (waiveRemaining && !waiverReason) throw new Error('A reason is required to waive the remaining balance.');
          if (waiveRemaining) {
            const tenant = tenantModel.getPrimaryTenant() || {};
            commercialWaiverModel.validateWaiver({
              sessionId, amount: waiverAmount, reason: waiverReason,
              cashierId, cashierName, tenantId: tenant.tenantId,
              additionalCollection: collectedNow
            });
          }
          paymentRecords = splitMode
            ? paymentModel.recordPaymentBatch({ sessionId, invoiceNumber: invoiceNo, expectedAmount: amount, entries: splitEntries, receivedBy: cashierId, receivedByName: cashierName })
            : [paymentModel.recordPayment({ sessionId, invoiceNumber: invoiceNo, amount: collectedNow, paymentMethod: selectedMethod, referenceNo: refNo, receivedBy: cashierId, receivedByName: cashierName })];
          if (waiveRemaining) {
            const tenant = tenantModel.getPrimaryTenant() || {};
            commercialWaiverModel.recordWaiver({
              sessionId, amount: waiverAmount, reason: waiverReason,
              invoiceNumbers: [invoiceNo, barInvoiceNo].filter(Boolean),
              billNumber: latestRev && latestRev.billNumber,
              cashierId, cashierName, tenantId: tenant.tenantId,
              operationId: 'WVR-' + sessionId + '-' + Date.now()
            });
            billRevisionModel.markRevisionPaid(sessionId, tenant.tenantId);
            sessionAuditModel.logEvent({
              sessionId, tableNumber: tableNo, eventType: 'COMMERCIAL_WAIVER_RECORDED',
              actorId: cashierId, actorName: cashierName, actorRole: 'CASHIER',
              description: 'Remaining bill balance waived as a commercial settlement',
              metadata: { amount: waiverAmount, reason: waiverReason, collected: collectedNow, invoiceNumbers: [invoiceNo, barInvoiceNo].filter(Boolean) },
              tenantId: tenant.tenantId
            });
          }
        } catch (error) {
          alert(error.message || 'Unable to record payment. Please verify the payment amounts.');
          return;
        }

        const totalCollected = paymentModel.getPaymentsForSession(sessionId).reduce((sum, row) => sum + Number(row.amount || 0), 0);
        const totalWaived = commercialWaiverModel.getTotalForSession(sessionId);
        const remainingBalance = Math.max(0, Math.round((billTotal - totalCollected - totalWaived) * 100) / 100);
        const financiallySettled = remainingBalance <= 0.01;
        if (financiallySettled) {
          sessionStateMachine.transitionMilestone(sessionId, SessionMilestones.PAYMENT_RECEIVED);
          tableStateMachine.transitionTableState(tableNo, PhysicalTableStates.PAID_CLEARING);
          platformEventBus.publish('table:state:changed', { tableNumber: tableNo, newState: PhysicalTableStates.PAID_CLEARING, sessionId });
        }
        sessionModel.updateSession(sessionId, {
          billStatus: financiallySettled ? 'PAID' : 'PARTIALLY_PAID',
          paymentStatus: totalWaived > 0 && financiallySettled ? 'SETTLED_WITH_WAIVER' : (financiallySettled ? 'SETTLED' : 'PARTIALLY_PAID'),
          amountCollected: totalCollected, waivedAmount: totalWaived, outstandingAmount: remainingBalance
        });

        const paymentSummary = paymentRecords.map(p => `${p.paymentMethod} ₹${p.amount.toFixed(2)}`).join(' + ');
        alert(`Payment received: ₹${paymentAmount().toFixed(2)} for ${tableLabel}. ${waiverToggle && waiverToggle.checked ? 'Waived: ' + moneyText(Math.max(0, amount - paymentAmount())) + '. ' : ''}Outstanding: ${moneyText(remainingBalance)}. Invoice: ${invoiceNo}${barInvoiceNo ? ' + ' + barInvoiceNo : ''}.`);
        modalEl.remove();
        this.updateContent(sessionUser);
      });
    }

    const mount = this.container.querySelector('#cashier-modal-mount');
    if (mount) mount.appendChild(modalEl);
  }

  destroy() {
    if (this._shiftPanel && typeof this._shiftPanel.destroy === 'function') {
      try { this._shiftPanel.destroy(); } catch (_) {}
      this._shiftPanel = null;
    }
    (this.unsubscribeEvents || []).forEach(u => { if (typeof u === 'function') u(); });
    this.unsubscribeEvents = [];
  }
}
