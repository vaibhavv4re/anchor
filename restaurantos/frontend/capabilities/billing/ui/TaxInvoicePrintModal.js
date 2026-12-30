/**
 * Capability Group 5 - Official Tax Invoice Browser Print Modal
 * Generates an official GST Tax Invoice print preview populated dynamically from TenantModel config & InvoiceModel.
 * Provisional customer copies remain consolidated. Issued mixed bills print
 * separate FOOD(GST) and BAR(VAT) documents from their immutable invoice records.
 * The settlement and payment remain single; invoice-register reprints can target
 * one fiscal document without duplicating the other section.
 */

import { printHtmlDocument, escapePrintText, renderHtmlToThermalBitmap } from '../../../shared/printing/standardPrint.js';
import { sessionProjectionService } from '../../../../../businessos/platform/session/sessionProjectionService.js';
import { billRevisionModel } from '../../../../../businessos/platform/billing/billRevisionModel.js';
import { invoiceModel, buildSplitInvoicePrintDocuments } from '../../../../../businessos/platform/billing/invoiceModel.js';
import { paymentModel } from '../../../../../businessos/platform/billing/paymentModel.js';
import { tenantModel } from '../../../../../businessos/platform/tenant/tenantModel.js';
import { calculateCeilingRoundOff } from '../../../../../businessos/platform/billing/billReportingUtils.js';
import { tableMasterModel, getTableDisplayLabel } from '../../../../../businessos/platform/layout/tableMasterModel.js';

/**
 * Format the tenant's structured address for printed documents.
 * Older tenant records may store address as a plain string; the current
 * profile stores it as { line1, line2, city, state, pinCode, country }.
 */
/**
 * Aggregate duplicate lines for receipt display only. Source orders/revisions
 * are never mutated. Variants, modifiers, notes, rates and tax classes remain
 * distinct when they differ.
 */
export function aggregatePrintableItems(items = []) {
  const rows = new Map();
  const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.keys(value).sort().reduce((out, key) => {
        out[key] = stable(value[key]);
        return out;
      }, {});
    }
    return value;
  };
  const fields = [
    'name', 'itemName', 'itemCode', 'menuItemId', 'productId',
    'variant', 'variantName', 'size', 'modifiers', 'addons', 'addOns',
    'notes', 'note', 'taxCategory', 'taxType', 'taxRate', 'gstRate',
    'vatRate', 'price', 'rate', 'unitPrice', 'discount',
    'discountPercent', 'discountAmount', 'category', 'rawCategory',
    'fiscalClassification', 'taxProfile', 'taxCategoryCode', 'taxRuleCode',
    'isLiquor', 'pricingMode', 'originalPrice', 'priceOverride'
  ];
  (Array.isArray(items) ? items : []).forEach(item => {
    if (!item || typeof item !== 'object') return;
    const identity = {};
    fields.forEach(field => {
      if (item[field] !== undefined && item[field] !== null) identity[field] = stable(item[field]);
    });
    const key = JSON.stringify(identity);
    const q = Number(item.quantity ?? item.qty ?? 1);
    const quantity = Number.isFinite(q) ? q : 1;
    const unitPrice = Number(item.price ?? item.rate ?? item.unitPrice ?? 0) || 0;
    const explicitAmount = item.lineTotal ?? item.totalAmount ?? item.amount;
    const amountValue = explicitAmount == null ? unitPrice * quantity : Number(explicitAmount);
    const amount = Number.isFinite(amountValue) ? amountValue : unitPrice * quantity;
    const existing = rows.get(key);
    if (existing) {
      existing.quantity += quantity;
      existing.lineTotal = Math.round((existing.lineTotal + amount + Number.EPSILON) * 100) / 100;
    } else {
      rows.set(key, { ...item, quantity, lineTotal: Math.round((amount + Number.EPSILON) * 100) / 100 });
    }
  });
  return Array.from(rows.values()).map(item => {
    const result = { ...item };
    if (Object.prototype.hasOwnProperty.call(result, 'qty')) result.qty = result.quantity;
    return result;
  });
}

export function formatTenantAddress(address, fallback = '') {
  if (typeof address === 'string') return address.trim() || fallback;
  if (!address || typeof address !== 'object' || Array.isArray(address)) return fallback;
  const parts = [
    address.line1,
    address.line2,
    address.landmark,
    address.city,
    address.state,
    address.pinCode || address.postalCode || address.zipCode,
    address.country
  ].filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  return parts.join(', ') || fallback;
}

export class TaxInvoicePrintModal {
  constructor({ sessionId, revisionIndex = null, invoiceId = null, onClose = null, onIssueSplit = null, provisional = false }) {
    this.sessionId = sessionId;
    this.revisionIndex = revisionIndex;
    this.invoiceId = invoiceId;
    this.onClose = onClose;
    this.provisional = provisional;
    // Official invoice callers may still provide this callback; provisional
    // customer copies never invoke it or consume invoice numbers.
    this.onIssueSplit = onIssueSplit;
    this.modalEl = null;
  }

  render() {
    this.modalEl = document.createElement('div');
    this.modalEl.className = 'lock-screen-overlay animate-fade-in';
    this.modalEl.style.zIndex = '999999';
    this.modalEl.style.display = 'flex';
    this.modalEl.style.alignItems = 'center';
    this.modalEl.style.justifyContent = 'center';

    this.modalEl.innerHTML = `
      <div class="card animate-fade-in printable-invoice-card" style="max-width:560px; width:92%; max-height:92vh; display:flex; flex-direction:column; padding:0; overflow:hidden; background:#ffffff; color:#000000; border-radius:12px; box-shadow:0 20px 40px rgba(0,0,0,0.4);">

        <!-- PRINT/ACTION HEADER BAR -->
        <div style="background:#1e293b; color:#ffffff; padding:12px 20px; display:flex; justify-content:space-between; align-items:center;">
          <div style="font-weight:400; font-size:0.9rem; display:flex; align-items:center; gap:8px;">
            <span>🖨️</span> ${this.provisional ? 'Customer Settlement Copy' : 'Invoice Print Preview'}
          </div>
          <div style="display:flex; gap:10px;">
            <button id="btn-do-browser-print" class="btn-primary" style="padding:6px 14px; font-weight:400; font-size:0.75rem; background:#10b981; color:#000; border:none; cursor:pointer;">
              🖨️ Print Now
            </button>
            <button id="btn-close-print-modal" class="btn-secondary" style="padding:6px 12px; font-weight:400; font-size:0.75rem; background:#334155; color:#fff; border:none; cursor:pointer;">
              ✕ Close
            </button>
          </div>
        </div>

        <!-- DOCUMENTS SCROLL AREA -->
        <div id="invoice-docs" style="flex:1; overflow-y:auto; padding:20px; font-family:'Courier New', Courier, monospace; color:#000000; background:#ffffff;"></div>
      </div>
    `;

    this.bindEvents();
    this.paintDocuments();
    return this.modalEl;
  }

  /**
   * Gather the authoritative bill data once. The engine's fiscalSections drive
   * the provisional consolidated preview; issued split invoices are rendered
   * from their own immutable FOOD/BAR records.
   */
  _readModel() {
    const proj = sessionProjectionService.getSessionProjection(this.sessionId);
    const revisions = billRevisionModel.getRevisionsForSession(this.sessionId);
    const latestRev = revisions.length > 0 ? revisions[revisions.length - 1] : null;
    const sessionInvoices = invoiceModel.getAllInvoicesForSession(this.sessionId);
    const allInvoices = this.invoiceId
      ? sessionInvoices.filter(i => i.id === this.invoiceId || i.invoiceNumber === this.invoiceId || i.invoice_number === this.invoiceId)
      : sessionInvoices;
    const barInv = allInvoices.find(i => i.billClass === 'BAR') || null;
    const invoice = allInvoices.find(i => i.billClass === 'FOOD') || allInvoices.find(i => i.billClass !== 'BAR') || allInvoices[0] || null;
    const payment = paymentModel.getPaymentForSession(this.sessionId);

    const activeRev = (this.revisionIndex !== null && revisions[this.revisionIndex])
      ? revisions[this.revisionIndex]
      : latestRev;

    const tenant = tenantModel.getPrimaryTenant() || {};
    const restaurantName = tenant.name || 'Anchor Bistro & Cafe';
    const gstin = tenant.gstin || '27AAAAA0000A1Z5';
    const fssai = tenant.fssaiLicenseNo || '12421008000123';
    const address = formatTenantAddress(tenant.address, 'Shop 4 & 5, Ocean Heights, Carter Road, Bandra West, Mumbai 400050');
    const phone = tenant.phone || '+91 98200 12345';

    const tableNo = proj ? proj.tableNumber : (activeRev ? activeRev.tableNumber : 1);
    const tableMaster = tableMasterModel.getTableMaster(
      (proj && (proj.tableId || proj.tableCode || proj.tableNumber))
      || (activeRev && (activeRev.tableId || activeRev.tableCode || activeRev.tableNumber))
    );
    const tableCode = (tableMaster ? getTableDisplayLabel(tableMaster) : '')
      || (proj && proj.tableCode) || (activeRev && activeRev.tableCode)
      || getTableDisplayLabel({ tableNumber: tableNo }) || 'T-01';
    const waiterName = proj ? proj.waiter.name : (activeRev ? activeRev.waiterName : 'Staff');

    const items = activeRev ? activeRev.items : (proj ? proj.itemizedList : []);
    const grossSales = parseFloat(activeRev ? (activeRev.grossSales || activeRev.subtotal) : (invoice ? (invoice.grossSales || invoice.grandTotal) : (proj ? proj.subtotal : 0))) || 0;
    const discountsTotal = parseFloat(activeRev ? (activeRev.discountsTotal || activeRev.discounts || 0) : (invoice ? (invoice.discountsTotal || 0) : 0)) || 0;
    const discountRecords = activeRev ? (activeRev.discountRecords || []) : (invoice ? (invoice.discountRecords || []) : []);
    // A persisted bill revision is already the approved financial snapshot.
    // Do not recalculate it against today's tax configuration for a customer
    // copy: doing so can make the printout differ from the invoice/settlement.
    // Cashier edits must first create a new revision; all documents then read it.
    const provisionalTax = null;
    const taxableAmount = parseFloat(provisionalTax ? provisionalTax.taxableAmount : (activeRev && activeRev.taxableAmount !== undefined ? activeRev.taxableAmount : (invoice && invoice.taxableAmount !== undefined ? invoice.taxableAmount : (grossSales - discountsTotal)))) || 0;

    const taxLines = provisionalTax ? (provisionalTax.taxLines || []) : (activeRev ? (activeRev.taxLines || []) : []);
    const charges = provisionalTax ? (provisionalTax.charges || []) : (activeRev ? (activeRev.charges || []) : (invoice ? (invoice.charges || []) : []));
    const serviceCharge = parseFloat(provisionalTax ? provisionalTax.serviceChargeAmount : (activeRev ? activeRev.serviceChargeAmount : (invoice ? (invoice.serviceChargeAmount || 0) : 0))) || 0;
    const serviceChargePercent = parseFloat(provisionalTax ? provisionalTax.serviceChargePercent : (activeRev ? activeRev.serviceChargePercent : (invoice ? invoice.serviceChargePercent : 0))) || 0;
    let grandTotal = parseFloat(provisionalTax ? provisionalTax.grandTotal : (activeRev ? activeRev.grandTotal : (invoice ? invoice.grandTotal : (proj ? proj.grandTotal : 0)))) || 0;
    if (invoice && invoice.combinedGrandTotal) {
      // Mixed settlement: the slip shows the combined payable across both records.
      grandTotal = parseFloat(invoice.combinedGrandTotal) || grandTotal;
    } else if (invoice && barInv) {
      grandTotal = Math.round(((parseFloat(invoice.grandTotal) || 0) + (parseFloat(barInv.grandTotal) || 0)) * 100) / 100;
    }

    const fiscalSections = (provisionalTax && Array.isArray(provisionalTax.fiscalSections) && provisionalTax.fiscalSections.length)
      ? provisionalTax.fiscalSections
      : (activeRev && Array.isArray(activeRev.fiscalSections) && activeRev.fiscalSections.length)
        ? activeRev.fiscalSections
      : (invoice && Array.isArray(invoice.fiscalSections) && invoice.fiscalSections.length)
        ? invoice.fiscalSections
        : (proj && Array.isArray(proj.fiscalSections) ? proj.fiscalSections : []);

    const invoiceNo = this.provisional ? 'PENDING FINAL INVOICE' : (invoice ? invoice.invoiceNumber : (payment ? payment.invoiceNumber : (activeRev && activeRev.invoiceNumber ? activeRev.invoiceNumber : 'DRAFT PREVIEW')));
    const isPaid = payment !== null;

    return { restaurantName, gstin, fssai, address, phone, tableNo, tableCode, waiterName, items, grossSales, discountsTotal, discountRecords, taxableAmount, taxLines, charges, serviceCharge, serviceChargePercent, grandTotal,
      ...((invoice && Number(invoice.settlementGrandTotalPayable || invoice.grandTotalPayable) > 0)
        ? {
            billTotalBeforeRounding: Number(invoice.settlementBillTotalBeforeRounding ?? invoice.billTotalBeforeRounding ?? grandTotal),
            roundOffAmount: Number(invoice.settlementRoundOffAmount ?? invoice.roundOffAmount ?? 0),
            grandTotalPayable: Number(invoice.settlementGrandTotalPayable ?? invoice.grandTotalPayable)
          }
        : (!this.provisional && activeRev && Number(activeRev.grandTotalPayable) > 0)
          ? {
              billTotalBeforeRounding: Number(activeRev.billTotalBeforeRounding ?? grandTotal),
              roundOffAmount: Number(activeRev.roundOffAmount || 0),
              grandTotalPayable: Number(activeRev.grandTotalPayable)
            }
          : calculateCeilingRoundOff(grandTotal)),
      fiscalSections, invoiceNo, isPaid,
      barInvoiceNo: barInv ? barInv.invoiceNumber : null,
      settlementId: (invoice && (invoice.settlementId || invoice.correlationId)) || (barInv && barInv.correlationId) || null,
      hasIssuedInvoice: sessionInvoices.length > 0,
      invoices: allInvoices,
      selectedInvoiceId: this.invoiceId };
  }

  /** Section grouping of line items for the item table. */
  _itemsTableHtml(model, sections) {
    const secs = (sections || []).filter(s => s && Array.isArray(s.items) && s.items.length);
    const renderRows = items => aggregatePrintableItems(items).map(it => {
      const quantity = Number(it.quantity ?? it.qty ?? 1);
      const price = Number(it.price ?? it.rate ?? it.unitPrice ?? 0) || 0;
      const amount = Number(it.lineTotal ?? it.totalAmount ?? it.amount ?? (price * quantity)) || 0;
      const name = escapePrintText(it.name || it.itemName || 'Item');
      return `
        <tr>
          <td style="padding:1.5px 0;vertical-align:top;">${name}</td>
          <td style="padding:1.5px 2px;text-align:center;white-space:nowrap;">${Number.isInteger(quantity) ? quantity : quantity.toFixed(2)}</td>
          <td style="padding:1.5px 0;text-align:right;white-space:nowrap;">${price.toFixed(2)}</td>
          <td style="padding:1.5px 0;text-align:right;white-space:nowrap;">${amount.toFixed(2)}</td>
        </tr>`;
    }).join('');
    if (!secs.length) return `<tbody>${renderRows(model.items || [])}</tbody>`;
    return `<tbody>${secs.map(s => `
      <tr><td colspan="4" style="padding:4px 0 1px;text-transform:uppercase;border-bottom:1px solid #777;">${escapePrintText(s.label || s.section || '')}</td></tr>
      ${renderRows(s.items)}
      <tr><td colspan="3" style="padding:1px 0;text-align:right;">${s.section === 'BAR' ? 'BAR' : 'FOOD'} Subtotal:</td><td style="padding:1px 0;text-align:right;">${(Number(s.subtotal) || 0).toFixed(2)}</td></tr>
    `).join('')}</tbody>`;
  }

  /**
   * Render fiscal totals per section; the bill-level service charge appears once.
   */
  _fiscalTotalsHtml(sections = [], serviceCharge = 0, serviceChargePercent = 0, docTotal = 0, discountRecords = [], discountsTotal = 0, rounding = null) {
    const r = rounding || calculateCeilingRoundOff(docTotal);
    const money = value => `₹${(Number(value) || 0).toFixed(2)}`;
    const discountRows = Number(discountsTotal) > 0
      ? `<div style="display:flex;justify-content:space-between;font-weight:400;"><span>TOTAL DISCOUNTS:</span><span>-${money(discountsTotal)}</span></div>${(discountRecords || []).map(d => `<div style="font-size:0.75rem;text-align:right;color:#333;">• ${d.reason || d.discountType || 'Discount'}${Number(d.discountPercent) > 0 ? ` (${Number(d.discountPercent)}%)` : ''}: -${money(d.discountAmount)}</div>`).join('')}`
      : '';
    const sectionRows = (sections || []).filter(s => s && Array.isArray(s.items) && s.items.length).map(s => {
      const label = s.label || (s.section === 'BAR' ? 'BAR & LIQUOR (EXCISE VAT)' : 'FOOD & NON-ALCOHOLIC BEVERAGES');
      const taxRows = (s.taxLines || []).map(t => `<div style="display:flex;justify-content:space-between;"><span>${t.type === 'LIQUOR_VAT' ? 'LIQUOR VAT' : t.type} (${Number(t.rate)||0}%):</span><span>${money(t.amount)}</span></div>`).join('');
      const otherCharges = (s.charges || []).filter(c => String(c.type||'').toUpperCase() !== 'SERVICE_CHARGE').map(c => `<div style="display:flex;justify-content:space-between;"><span>${String(c.type||'').replace(/_/g,' ')} (${Number(c.rate)||0}%):</span><span>${money(c.amount)}</span></div>`).join('');
      return `<div style="margin:4px 0;padding:3px 0;border-top:1px solid #999;"><div style="font-weight:400;text-transform:uppercase;margin-bottom:2px;">${label}</div><div style="display:flex;justify-content:space-between;"><span>Section Subtotal:</span><span>${money(s.subtotal)}</span></div>${Number(s.discounts)>0?`<div style="display:flex;justify-content:space-between;"><span>Discount:</span><span>-${money(s.discounts)}</span></div>`:''}<div style="display:flex;justify-content:space-between;font-weight:400;"><span>Taxable Value:</span><span>${money(s.taxableAmount)}</span></div>${taxRows}${otherCharges}<div style="display:flex;justify-content:space-between;font-weight:400;border-top:1px solid #777;margin-top:4px;padding-top:3px;"><span>Section Total:</span><span>${money(s.sectionTotal)}</span></div></div>`;
    }).join('');
    const chargeRow = Number(serviceCharge)>0 ? `<div style="display:flex;justify-content:space-between;border-top:1px solid #999;padding-top:5px;margin-top:5px;"><span>SERVICE CHARGE (${Number(serviceChargePercent)||0}%):</span><span>${money(serviceCharge)}</span></div>` : '';
    const roundRows = Number(r.roundOffAmount)>0 ? `<div style="display:flex;justify-content:space-between;border-top:1px dotted #999;padding-top:3px;margin-top:3px;"><span>BILL TOTAL:</span><span>${money(r.billTotalBeforeRounding)}</span></div><div style="display:flex;justify-content:space-between;"><span>ROUND OFF:</span><span>+${money(r.roundOffAmount)}</span></div>` : '';
    return `<div style="border-top:1px dashed #000;border-bottom:1px dashed #000;padding:4px 0;margin-bottom:5px;font-size:0.75rem;">${discountRows}${sectionRows}${chargeRow}${roundRows}<div style="display:flex;justify-content:space-between;font-size:0.95rem;font-weight:400;border-top:1px solid #777;margin-top:4px;padding-top:3px;"><span>TOTAL PAYABLE:</span><span>${money(r.grandTotalPayable)}</span></div></div>`;
  }

  /**
   * Build the consolidated guest bill document: all fiscal sections, one
   * grand total. For mixed Food+Bar settlements the linked BAR/VAT invoice
   * number and shared settlement id ride along as cross-reference lines.
   */
  _buildDoc(o) {
    const {
      name, gstin, fssai, address, phone, title, invoiceNo, isDraft,
      tableNo, tableCode, waiterName, isPaid,
      sections, items, grossSales, discountsTotal, discountRecords, taxableAmount,
      taxLines, charges, serviceCharge, serviceChargePercent, docTotal, barInvoiceNo, settlementId,
      billTotalBeforeRounding, roundOffAmount, grandTotalPayable
    } = o;
    const rounding = (grandTotalPayable != null && Number(grandTotalPayable) > 0 && billTotalBeforeRounding != null)
      ? { billTotalBeforeRounding: Number(billTotalBeforeRounding), roundOffAmount: Number(roundOffAmount || 0), grandTotalPayable: Number(grandTotalPayable) }
      : calculateCeilingRoundOff(docTotal);

    const itemRows = (sections && sections.length) ? this._itemsTableHtml({ items }, sections) : this._itemsTableHtml({ items }, []);

    return `
      <div class="invoice-print-doc" data-print-doc="1" style="border:0; padding:6px 4px; margin:0 auto 8px; max-width:480px; line-height:1.18;">

        <div style="text-align:center; border-bottom:1px solid #777; padding-bottom:5px; margin-bottom:5px;">
          <div style="font-size:1rem; font-weight:400; letter-spacing:0.3px; text-transform:uppercase;">${name}</div>
          <div style="font-size:0.8rem;">${address || ''}</div>
          <div style="font-size:0.72rem; font-weight:400;">TEL: ${phone || ''}</div>
          <div style="font-size:0.72rem; font-weight:400; margin-top:1px;">GSTIN: ${gstin || ''}${fssai ? ' • FSSAI: ' + fssai : ''}</div>
          <div style="font-size:0.78rem; font-weight:400; text-transform:uppercase; margin-top:3px; display:inline-block; padding:1px 5px;">
            ${this.provisional ? 'PROVISIONAL SETTLEMENT COPY' : (isDraft ? 'DRAFT ' + title : title)}
          </div>
        </div>

        <div style="display:flex; justify-content:space-between; gap:6px; font-size:0.7rem; border-bottom:1px solid #777; padding-bottom:4px; margin-bottom:5px;">
          <div>
            <div>INVOICE NO: ${invoiceNo}</div>
            ${barInvoiceNo ? `<div>BAR TAX INVOICE: ${barInvoiceNo}</div>` : ''}
            ${settlementId ? `<div>SETTLEMENT: ${settlementId}</div>` : ''}
            <div>TABLE: ${escapePrintText(tableCode)}</div>
            <div>WAITER: ${waiterName}</div>
          </div>
          <div style="text-align:right;">
            <div>DATE: ${new Date().toLocaleDateString('en-IN')}</div>
            <div>TIME: ${new Date().toLocaleTimeString('en-IN', {hour:'2-digit', minute:'2-digit'})}</div>
            <div>STATUS: ${this.provisional ? 'AWAITING CUSTOMER APPROVAL' : (isPaid ? 'PAID / SETTLED' : 'UNPAID')}</div>
          </div>
        </div>

        <table style="width:100%; table-layout:fixed; border-collapse:collapse; font-size:0.72rem; margin-bottom:5px;">
          <thead>
            <tr style="border-bottom:1px solid #000; text-align:left;">
              <th style="padding:2px 0;width:52%;font-weight:400;">ITEM DESCRIPTION</th>
              <th style="padding:2px 0; text-align:center;width:10%;font-weight:400;">QTY</th>
              <th style="padding:2px 0; text-align:right;width:17%;font-weight:400;">RATE</th>
              <th style="padding:2px 0; text-align:right;width:21%;font-weight:400;">AMOUNT</th>
            </tr>
          </thead>
          ${itemRows}
        </table>

${this.provisional && sections && sections.some(section => section && Array.isArray(section.items) && section.items.length) ? this._fiscalTotalsHtml(sections, serviceCharge, serviceChargePercent, docTotal, discountRecords, discountsTotal, rounding) : `        <div style="border-top:1px dashed #000; border-bottom:1px dashed #000; padding:8px 0; margin-bottom:12px; font-size:0.75rem;">
          <div style="display:flex; justify-content:space-between;"><span>GROSS SUBTOTAL:</span> <span>₹${(grossSales || 0).toFixed(2)}</span></div>
          ${(discountsTotal > 0) ? `
            <div style="display:flex; justify-content:space-between; font-weight:400;"><span>LESS DISCOUNTS:</span> <span>-₹${(discountsTotal || 0).toFixed(2)}</span></div>
            ${(discountRecords || []).map(d => `<div style="font-size:0.75rem; text-align:right; color:#333;">• ${d.reason || d.discountType}: -₹${parseFloat(d.discountAmount).toFixed(2)}</div>`).join('')}
          ` : ''}
          <div style="display:flex; justify-content:space-between; font-weight:400; border-top:1px dotted #000; padding-top:4px; margin-top:2px;"><span>NET TAXABLE VALUE:</span> <span>₹${(taxableAmount || 0).toFixed(2)}</span></div>
          ${(taxLines || []).map(t => `
            <div style="display:flex; justify-content:space-between;"><span>${t.type === 'LIQUOR_VAT' ? 'VAT' : t.type} (${t.rate}%):</span> <span>₹${(t.amount || 0).toFixed(2)}</span></div>`).join('')}
          ${(charges || []).map(c => `
            <div style="display:flex; justify-content:space-between;"><span>${String(c.type || '').replace('_', ' ')} (${c.rate}%):</span> <span>₹${(c.amount || 0).toFixed(2)}</span></div>`).join('')}
          ${(!(charges || []).length && serviceCharge > 0) ? `
            <div style="display:flex; justify-content:space-between;"><span>SERVICE CHARGE:</span> <span>₹${(serviceCharge || 0).toFixed(2)}</span></div>` : ''}
          ${rounding.roundOffAmount > 0 ? `
            <div style="display:flex; justify-content:space-between; border-top:1px dotted #000; padding-top:4px; margin-top:4px;"><span>BILL TOTAL:</span> <span>₹${rounding.billTotalBeforeRounding.toFixed(2)}</span></div>
            <div style="display:flex; justify-content:space-between;"><span>ROUND OFF:</span> <span>+₹${rounding.roundOffAmount.toFixed(2)}</span></div>` : ''}
          <div style="display:flex; justify-content:space-between; font-size:0.95rem; font-weight:400; border-top:2px solid #000; margin-top:6px; padding-top:6px;"><span>TOTAL PAYABLE:</span> <span>₹${rounding.grandTotalPayable.toFixed(2)}</span></div>
        </div>`}

        ${barInvoiceNo ? `
          <div style="text-align:center; font-size:0.75rem; margin-bottom:10px; padding:6px; border:1px dashed #000; border-radius:6px;">
            Food (GST) &amp; Bar (VAT) invoiced separately under one settlement of ₹${(docTotal || 0).toFixed(2)}
          </div>` : ''}

        <div style="text-align:center; font-size:0.75rem;">
          <div>THANK YOU FOR DINING WITH US!</div>
          <div style="margin-top:2px;">HAVE A WONDERFUL DAY</div>
          <div style="font-size:0.65rem; color:#555; margin-top:8px;">Powered by Anchor RestaurantOS • CBIC GST Compliant</div>
        </div>
      </div>
    `;
  }

  paintDocuments() {
    const container = this.modalEl.querySelector('#invoice-docs');
    if (!container) return;
    const m = this._readModel();

    // Issued FOOD/GST and BAR/VAT records are separate fiscal documents.
    // An invoice-register reprint passes one ID and therefore prints one record.
    const splitDocuments = buildSplitInvoicePrintDocuments(m.invoices, m);
    if (!this.provisional && splitDocuments.length) {
      this._mixedPending = false;
      container.innerHTML = splitDocuments.map(doc => this._buildDoc(doc)).join('');
      return;
    }

    const sections = m.fiscalSections || [];
    const barSec = sections.find(s => s && s.section === 'BAR' && Array.isArray(s.items) && s.items.length);
    const foodSec = sections.find(s => s && s.section === 'FOOD' && Array.isArray(s.items) && s.items.length);
    const isMixed = !!(barSec && foodSec);

    // For a mixed bill the linked invoice pair is committed on first print
    // (idempotent via onIssueSplit); until then both numbers show as drafts.
    const split = this._splitResult || null;
    let invoiceNo = m.invoiceNo;
    let barInvoiceNo = m.barInvoiceNo;
    let settlementId = m.settlementId;
    this._mixedPending = !this.provisional && isMixed && !m.hasIssuedInvoice;
    if (split && split.foodInvoice) {
      invoiceNo = split.foodInvoice.invoiceNumber;
      barInvoiceNo = split.barInvoice ? split.barInvoice.invoiceNumber : barInvoiceNo;
      settlementId = split.settlementId || settlementId;
      this._mixedPending = false;
    } else if (this._mixedPending) {
      invoiceNo = 'DRAFT-FOOD (issue on print)';
      barInvoiceNo = 'DRAFT-BAR (issue on print)';
    }

    container.innerHTML = this._buildDoc({
      name: m.restaurantName, gstin: m.gstin, fssai: m.fssai, address: m.address, phone: m.phone,
      title: this.provisional ? 'CUSTOMER SETTLEMENT COPY' : 'TAX INVOICE', invoiceNo, isDraft: this.provisional || String(invoiceNo).startsWith('DRAFT'),
      tableNo: m.tableNo, tableCode: m.tableCode, waiterName: m.waiterName, isPaid: m.isPaid,
      sections: sections, items: m.items, grossSales: m.grossSales, discountsTotal: m.discountsTotal,
      discountRecords: m.discountRecords, taxableAmount: m.taxableAmount, taxLines: m.taxLines,
      charges: m.charges, serviceCharge: m.serviceCharge, serviceChargePercent: m.serviceChargePercent, docTotal: m.grandTotal,
      billTotalBeforeRounding: m.billTotalBeforeRounding, roundOffAmount: m.roundOffAmount, grandTotalPayable: m.grandTotalPayable,
      barInvoiceNo, settlementId
    });
  }

  bindEvents() {
    const closeBtn = this.modalEl.querySelector('#btn-close-print-modal');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        this.modalEl.remove();
        if (this.onClose) this.onClose();
      });
    }

    const printBtn = this.modalEl.querySelector('#btn-do-browser-print');
    if (printBtn) {
      printBtn.addEventListener('click', async () => {
        // Preserve the existing explicit invoice-issuance moment for mixed bills.
        if (!this.provisional && this._mixedPending && typeof this.onIssueSplit === 'function' && !this._splitResult) {
          try { const res = this.onIssueSplit(); if (res && res.foodInvoice) this._splitResult = res; }
          catch (err) { console.warn('[TaxInvoicePrintModal] split issue error:', err && err.message); }
          this.paintDocuments();
        }
        printBtn.disabled = true;
        try { await this._printCashierDocument(); }
        finally { if (printBtn.isConnected) printBtn.disabled = false; }
      });
    }
  }

  async _printCashierDocument({ forceBrowser = false } = {}) {
    const docs = Array.from(this.modalEl.querySelectorAll('[data-print-doc]'));
    const docContent = docs.map(d => d.outerHTML).join('\\n<div style="page-break-after:always;"></div>\\n');
    const browserFallback = () => printHtmlDocument({ title: 'Print Customer Copy', bodyHtml: docContent, paperWidthMm: 80 });
    if (forceBrowser) return browserFallback();

    const dg = invoiceModel._getDataGateway();
    const isLanAuth = Boolean(dg && dg.lanAuthoritative && dg.cloudAdapter && typeof dg.cloudAdapter._request === 'function');
    if (!isLanAuth) return browserFallback();
    if (!docs.length) throw new Error('PRINT_DOCUMENT_EMPTY');

    const requestId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `cashier-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let postAttempted = false;
    try {
      // Render the same styled HTML at both supported paper widths. The
      // server chooses the raster for the actual eligible CASHIER printer.
      // No separate config/heartbeat preflight can trigger a false fallback.
      const [raster58, raster80] = await Promise.all([58, 80].map(async paperWidthMm => ({
        paperWidthMm,
        documents: await Promise.all(docs.map(doc => renderHtmlToThermalBitmap(doc, paperWidthMm)))
      })));
      postAttempted = true;
      const result = await dg.cloudAdapter._request('POST', '/api/print-jobs/cashier-document', {
        requestId,
        title: this.provisional ? 'CUSTOMER SETTLEMENT COPY' : 'TAX INVOICE',
        rasters: { '58': raster58, '80': raster80 }
      });
      if (result && result.fallbackToBrowser) return browserFallback();
      if (result && (result.jobs?.length || result.duplicateRequest)) return result;
      throw new Error('PRINT_QUEUE_RESULT_UNCONFIRMED');
    } catch (err) {
      const code = err && (err.code || err.message || err.name) || 'UNKNOWN_PRINT_ERROR';
      console.error('[TaxInvoicePrintModal] silent cashier print failed', {
        stage: postAttempted ? 'QUEUE_POST' : 'HTML_TO_THERMAL_RENDER',
        code,
        status: err && err.status
      });
      if (!postAttempted) {
        // Rasterization failed before any job was submitted, so opening the
        // browser dialog cannot create a duplicate. Fall back in this same
        // user action instead of asking the cashier to find a second control.
        console.warn('[TaxInvoicePrintModal] opening browser print fallback after thermal preparation failed', code);
        try {
          return await browserFallback();
        } catch (browserError) {
          const browserCode = browserError && (browserError.code || browserError.message || browserError.name) || 'BROWSER_PRINT_FAILED';
          alert(`Silent printing could not prepare the thermal document (${code}), and browser printing could not start (${browserCode}). Use the dedicated browser-print icon to retry.`);
          return null;
        }
      }
      alert(`Silent print request failed (${code}). Check the CASHIER print queue before retrying to avoid duplicate copies. Use the dedicated browser-print icon only after checking the queue.`);
      return null;
    }
  }

  async printDirect(options = {}) {
    // Build the same document markup without presenting the preview modal.
    this.modalEl = document.createElement('div');
    this.modalEl.style.position = 'fixed';
    this.modalEl.style.left = '-10000px';
    this.modalEl.style.top = '0';
    this.modalEl.innerHTML = '<div id="invoice-docs"></div>';
    document.body.appendChild(this.modalEl);
    try {
      this.paintDocuments();
      if (!this.provisional && this._mixedPending && typeof this.onIssueSplit === 'function' && !this._splitResult) {
        const res = this.onIssueSplit();
        if (res && res.foodInvoice) this._splitResult = res;
        this.paintDocuments();
      }
      return await this._printCashierDocument(options);
    } finally {
      this.modalEl.remove();
      this.modalEl = null;
    }
  }

  _openPrintWindow() { return this._printCashierDocument(); }}
