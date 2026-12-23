/**
 * Shared Retail (Wine Store) Receipt Builder
 *
 * Aligns Retail "Print Customer Copy" output with Food & Bar TaxInvoicePrintModal:
 * dynamic tenant header (legal/trade name, address, phone, GSTIN, excise/FSSAI licence),
 * 4-column itemized table (Item, Qty, Rate, Amount), gross/discount/taxable breakdown,
 * explicit retail tax lines (VAT / CGST / SGST / IGST with rate %), ceiling round-off,
 * payment method / reference, cashier, customer, and safe HTML escaping via standardPrint.js.
 */

import { printHtmlDocument, escapePrintText } from '../../../shared/printing/standardPrint.js';
import { tenantModel } from '../../../../../businessos/platform/tenant/tenantModel.js';
import { taxConfigurationModel } from '../../../../../businessos/platform/accounting/taxConfigurationModel.js';
import { offlineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { calculateCeilingRoundOff } from '../../../../../businessos/platform/billing/billReportingUtils.js';
import { formatTenantAddress, aggregatePrintableItems } from '../../billing/ui/TaxInvoicePrintModal.js';

function money(value) {
  return `₹${(Math.round((Number(value) || 0) * 100) / 100).toFixed(2)}`;
}

function formatPersistedDateTime(raw) {
  if (!raw) return { date: '—', time: '—' };
  const d = new Date(raw);
  if (!Number.isFinite(d.getTime())) return { date: '—', time: '—' };
  return {
    date: d.toLocaleDateString('en-IN'),
    time: d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
  };
}

function formatTaxLineLabel(t = {}) {
  const rawType = String(t.type || t.label || t.name || t.taxCategory || 'TAX');
  const displayType = rawType === 'LIQUOR_VAT' ? 'LIQUOR VAT' : rawType.replace(/_/g, ' ');
  const rate = Number(t.rate);
  if (Number.isFinite(rate) && rate > 0 && !displayType.includes('%')) {
    return `${displayType} (${rate}%)`;
  }
  return displayType;
}

export function buildRetailReceiptHtml({
  invoice = null,
  sale = null,
  payment = null,
  tenant = null,
  barBilling = null,
  provisional = false
} = {}) {
  const tenantId = (invoice && (invoice.tenantId || invoice.tenant_id))
    || (sale && (sale.tenantId || sale.tenant_id))
    || (payment && (payment.tenantId || payment.tenant_id))
    || 'tenant_h0qc7wf';

  const resolvedTenant = tenant || tenantModel.getPrimaryTenant() || {};
  const resolvedBar = barBilling || taxConfigurationModel.getBarBillingConfig(tenantId) || {};
  const docType = String((invoice && (invoice.documentType || invoice.document_type)) || '').toUpperCase();
  const isCredit = docType === 'CREDIT_NOTE';

  const useSeparateBar = Boolean(resolvedBar.separateExciseLicence && (resolvedBar.tradeName || resolvedBar.legalName));
  const entityName = (useSeparateBar ? (resolvedBar.tradeName || resolvedBar.legalName) : null)
    || resolvedTenant.tradeName
    || resolvedTenant.name
    || 'Retail Wine Store';
  const address = formatTenantAddress(
    (useSeparateBar ? resolvedBar.address : null) || resolvedTenant.address,
    ''
  );
  const phone = (useSeparateBar ? resolvedBar.phone : null) || resolvedTenant.phone || '';
  const gstin = (useSeparateBar ? resolvedBar.gstin : null) || resolvedTenant.gstin || '';
  const exciseLicence = resolvedBar.exciseLicenceNo || resolvedBar.exciseLicenseNo || resolvedTenant.exciseLicenceNo || '';
  const fssai = resolvedTenant.fssaiLicenseNo || resolvedTenant.fssaiLicense || '';

  const invoiceNo = (invoice && (invoice.invoiceNumber || invoice.invoice_number))
    || (sale && (sale.invoiceNumber || sale.invoice_number))
    || '—';
  const saleNo = (invoice && (invoice.retailSaleNumber || invoice.saleNumber || invoice.sale_number))
    || (sale && (sale.saleNumber || sale.sale_number))
    || '';
  const settlementId = (invoice && (invoice.settlementId || invoice.settlement_id))
    || (sale && (sale.settlementId || sale.settlement_id))
    || (payment && (payment.id || payment.paymentId))
    || '';
  const cashierName = (invoice && (invoice.cashierName || invoice.cashier_name))
    || (sale && (sale.operatorName || sale.operator_name))
    || (payment && (payment.receivedByName || payment.received_by_name))
    || '—';
  const customerName = (sale && (sale.customerName || sale.customer_name))
    || (invoice && (invoice.customerName || invoice.customer_name))
    || 'Walk-in';
  const settlementType = String((invoice && (invoice.settlementType || invoice.settlement_type)) || (sale && (sale.settlementType || sale.settlement_type)) || 'STANDARD').toUpperCase();
  const isComplimentary = settlementType === 'COMPLIMENTARY';
  const complimentaryReason = (invoice && (invoice.complimentaryReason || invoice.complimentary_reason))
    || (sale && (sale.complimentaryReason || sale.complimentary_reason))
    || '';
  const paymentMethod = isComplimentary
    ? `COMPLIMENTARY${complimentaryReason ? ' (' + complimentaryReason + ')' : ''}`
    : ((sale && sale.paymentSummary)
        || (payment && (payment.paymentMethod || payment.payment_method))
        || (sale && (sale.paymentMethod || sale.payment_method))
        || '');
  const referenceNo = (payment && (payment.referenceNo || payment.reference_no))
    || (sale && (sale.referenceNo || sale.reference_no))
    || '';
  const timestamp = (invoice && (invoice.issuedAt || invoice.issued_at || invoice.createdAt || invoice.created_at))
    || (sale && (sale.occurredAt || sale.occurred_at || sale.createdAt || sale.created_at))
    || (payment && (payment.receivedAt || payment.received_at || payment.createdAt || payment.created_at))
    || '';
  const { date, time } = formatPersistedDateTime(timestamp);

  const items = (invoice && Array.isArray(invoice.items) && invoice.items.length)
    ? invoice.items
    : ((sale && Array.isArray(sale.lines)) ? sale.lines : []);
  const totals = (sale && sale.totals) || {};

  const grossSales = Number(invoice?.grossSales ?? totals.grossSales ?? 0) || 0;
  const discountsTotal = Number(invoice?.discountsTotal ?? totals.discountsTotal ?? 0) || 0;
  const taxableAmount = Number(invoice?.taxableAmount ?? totals.taxableAmount ?? (grossSales - discountsTotal)) || 0;
  const rawTaxLines = Array.isArray(invoice?.taxLines) && invoice.taxLines.length
    ? invoice.taxLines
    : (Array.isArray(totals.taxLines) ? totals.taxLines : []);
  const grandTotal = Number(
    invoice?.grandTotal ?? invoice?.grand_total ?? sale?.grandTotal ?? sale?.grand_total ?? totals.grandTotal ?? 0
  ) || 0;

  // Build explicit tax lines, falling back to scalar columns if taxLines is empty
  let taxRowsHtml = '';
  if (rawTaxLines.length > 0) {
    taxRowsHtml = rawTaxLines.map(t => `
      <div style="display:flex; justify-content:space-between;">
        <span>${escapePrintText(formatTaxLineLabel(t))}:</span>
        <span>${money(t.amount)}</span>
      </div>`).join('');
  } else {
    const fallbackTax = [
      ['VAT', invoice?.vatAmount ?? totals.vatAmount],
      ['CGST', invoice?.cgstAmount ?? totals.cgstAmount],
      ['SGST', invoice?.sgstAmount ?? totals.sgstAmount],
      ['IGST', invoice?.igstAmount ?? totals.igstAmount]
    ].filter(([, amt]) => Math.abs(Number(amt) || 0) > 0);
    if (fallbackTax.length > 0) {
      taxRowsHtml = fallbackTax.map(([lbl, amt]) => `
        <div style="display:flex; justify-content:space-between;">
          <span>${lbl}:</span>
          <span>${money(amt)}</span>
        </div>`).join('');
    }
  }

  const hasExplicitRounding = invoice
    && invoice.grandTotalPayable != null
    && Number(invoice.grandTotalPayable) > 0
    && invoice.billTotalBeforeRounding != null;
  const rounding = isCredit
    ? { billTotalBeforeRounding: grandTotal, roundOffAmount: 0, grandTotalPayable: grandTotal }
    : (hasExplicitRounding
        ? {
            billTotalBeforeRounding: Number(invoice.billTotalBeforeRounding),
            roundOffAmount: Number(invoice.roundOffAmount || 0),
            grandTotalPayable: Number(invoice.grandTotalPayable)
          }
        : calculateCeilingRoundOff(grandTotal));

  const itemRowsHtml = aggregatePrintableItems(items).map(it => {
    const qty = Number(it.quantity ?? it.qty ?? 1);
    const rate = Number(it.price ?? it.unitPrice ?? it.rate ?? 0) || 0;
    const lineTotal = Number(it.lineTotal ?? it.totalAmount ?? (rate * qty)) || 0;
    const name = escapePrintText(it.name || it.itemName || 'Item');
    return `
      <tr>
        <td style="padding:1.5px 0;vertical-align:top;">${name}</td>
        <td style="padding:1.5px 2px;text-align:center;white-space:nowrap;">${Number.isInteger(qty) ? qty : qty.toFixed(2)}</td>
        <td style="padding:1.5px 0;text-align:right;white-space:nowrap;">${rate.toFixed(2)}</td>
        <td style="padding:1.5px 0;text-align:right;white-space:nowrap;">${lineTotal.toFixed(2)}</td>
      </tr>`;
  }).join('');

  const licenseParts = [
    gstin ? `GSTIN: ${escapePrintText(gstin)}` : '',
    exciseLicence ? `EXCISE LIC: ${escapePrintText(exciseLicence)}` : '',
    fssai ? `FSSAI: ${escapePrintText(fssai)}` : ''
  ].filter(Boolean);

  return `
    <div class="invoice-print-doc" data-print-doc="1" style="border:0; padding:6px 4px; margin:0 auto 8px; max-width:480px; line-height:1.18;">
      <div style="text-align:center; border-bottom:1px solid #777; padding-bottom:5px; margin-bottom:5px;">
        <div style="font-size:1rem; font-weight:700; letter-spacing:0.3px; text-transform:uppercase;">${escapePrintText(entityName)}</div>
        ${address ? `<div style="font-size:0.78rem;">${escapePrintText(address)}</div>` : ''}
        ${phone ? `<div style="font-size:0.72rem;">TEL: ${escapePrintText(phone)}</div>` : ''}
        ${licenseParts.length ? `<div style="font-size:0.7rem; margin-top:1px;">${licenseParts.join(' • ')}</div>` : ''}
        <div style="font-size:0.78rem; font-weight:700; text-transform:uppercase; margin-top:3px; display:inline-block; padding:1px 5px;">
          ${provisional ? 'PROVISIONAL CUSTOMER COPY' : (isCredit ? 'CREDIT NOTE · CUSTOMER COPY' : 'RETAIL TAX INVOICE · CUSTOMER COPY')}
        </div>
      </div>

      <div style="display:flex; justify-content:space-between; gap:6px; font-size:0.7rem; border-bottom:1px solid #777; padding-bottom:4px; margin-bottom:5px;">
        <div>
          <div>INVOICE NO: ${escapePrintText(invoiceNo)}</div>
          ${saleNo ? `<div>SALE NO: ${escapePrintText(saleNo)}</div>` : ''}
          ${settlementId ? `<div>SETTLEMENT: ${escapePrintText(settlementId)}</div>` : ''}
          <div>CASHIER: ${escapePrintText(cashierName)}</div>
          <div>CUSTOMER: ${escapePrintText(customerName)}</div>
        </div>
        <div style="text-align:right;">
          <div>DATE: ${escapePrintText(date)}</div>
          <div>TIME: ${escapePrintText(time)}</div>
          <div>STATUS: ${provisional ? 'AWAITING PAYMENT' : (isCredit ? 'CREDIT NOTE' : (isComplimentary ? 'COMPLIMENTARY' : (payment || settlementId ? 'PAID / SETTLED' : 'ISSUED')))}</div>
          ${paymentMethod ? `<div>PAYMENT: ${escapePrintText(String(paymentMethod).toUpperCase())}${referenceNo ? ' (' + escapePrintText(referenceNo) + ')' : ''}</div>` : ''}
        </div>
      </div>

      <table style="width:100%; table-layout:fixed; border-collapse:collapse; font-size:0.72rem; margin-bottom:5px;">
        <thead>
          <tr style="border-bottom:1px solid #000; text-align:left;">
            <th style="padding:2px 0;width:52%;font-weight:700;">ITEM DESCRIPTION</th>
            <th style="padding:2px 0;text-align:center;width:10%;font-weight:700;">QTY</th>
            <th style="padding:2px 0;text-align:right;width:17%;font-weight:700;">RATE</th>
            <th style="padding:2px 0;text-align:right;width:21%;font-weight:700;">AMOUNT</th>
          </tr>
        </thead>
        <tbody>${itemRowsHtml || '<tr><td colspan="4" style="padding:4px 0;text-align:center;">No line items</td></tr>'}</tbody>
      </table>

      <div style="border-top:1px dashed #000; border-bottom:1px dashed #000; padding:6px 0; margin-bottom:8px; font-size:0.75rem;">
        ${grossSales !== 0 ? `<div style="display:flex; justify-content:space-between;"><span>GROSS SUBTOTAL:</span><span>${money(grossSales)}</span></div>` : ''}
        ${Math.abs(discountsTotal) > 0 ? `<div style="display:flex; justify-content:space-between;"><span>LESS DISCOUNTS:</span><span>-${money(Math.abs(discountsTotal))}</span></div>` : ''}
        <div style="display:flex; justify-content:space-between; border-top:1px dotted #000; padding-top:3px; margin-top:2px;"><span>NET TAXABLE VALUE:</span><span>${money(taxableAmount)}</span></div>
        ${taxRowsHtml}
        ${(!isCredit && rounding.roundOffAmount > 0) ? `
          <div style="display:flex; justify-content:space-between; border-top:1px dotted #000; padding-top:3px; margin-top:3px;"><span>BILL TOTAL:</span><span>${money(rounding.billTotalBeforeRounding)}</span></div>
          <div style="display:flex; justify-content:space-between;"><span>ROUND OFF:</span><span>+${money(rounding.roundOffAmount)}</span></div>` : ''}
        <div style="display:flex; justify-content:space-between; font-size:0.95rem; font-weight:700; border-top:2px solid #000; margin-top:5px; padding-top:5px;">
          <span>${isCredit ? 'TOTAL REFUND:' : 'TOTAL PAYABLE:'}</span>
          <span>${money(rounding.grandTotalPayable)}</span>
        </div>
      </div>

      <div style="text-align:center; font-size:0.7rem; margin-top:6px;">
        <div>Thank you for shopping with us!</div>
      </div>
    </div>`;
}

export function resolveRetailRelatedRecords({ invoice = null, sale = null } = {}) {
  const tenantId = (invoice && (invoice.tenantId || invoice.tenant_id))
    || (sale && (sale.tenantId || sale.tenant_id))
    || null;
  const matchTenant = r => !tenantId || (r.tenantId || r.tenant_id) === tenantId;
  const invNo = (invoice && (invoice.invoiceNumber || invoice.invoice_number))
    || (sale && (sale.invoiceNumber || sale.invoice_number))
    || null;
  const saleNo = (invoice && (invoice.retailSaleNumber || invoice.saleNumber || invoice.sale_number))
    || (sale && (sale.saleNumber || sale.sale_number))
    || null;
  const corrId = (invoice && (invoice.correlationId || invoice.correlation_id))
    || (sale && (sale.correlationId || sale.correlation_id))
    || null;

  const resolvedInvoice = invoice || (offlineStore.getCollection('invoices') || []).find(i => {
    if (!matchTenant(i)) return false;
    const iCorr = i.correlationId || i.correlation_id;
    const iSale = i.retailSaleNumber || i.saleNumber || i.sale_number;
    if (corrId) return iCorr === corrId;
    if (saleNo && iSale) return iSale === saleNo;
    return Boolean(invNo && (i.invoiceNumber || i.invoice_number) === invNo);
  }) || null;
  const resolvedSale = sale || (offlineStore.getCollection('retail_sales') || []).find(s => {
    if (!matchTenant(s)) return false;
    const sCorr = s.correlationId || s.correlation_id;
    if (corrId) return sCorr === corrId;
    if (saleNo) return (s.saleNumber || s.sale_number) === saleNo;
    return Boolean(invNo && (s.invoiceNumber || s.invoice_number) === invNo);
  }) || null;
  const resolvedPayment = (offlineStore.getCollection('payments') || []).find(p => {
    if (!matchTenant(p)) return false;
    if ((p.businessUnit || p.business_unit) !== 'RETAIL') return false;
    const pCorr = p.correlationId || p.correlation_id;
    if (corrId) return pCorr === corrId;
    if (saleNo && (p.retailSaleNumber || p.saleNumber || p.sale_number) === saleNo) return true;
    return Boolean(invNo && (p.invoiceNumber || p.invoice_number) === invNo);
  }) || null;

  return { invoice: resolvedInvoice, sale: resolvedSale, payment: resolvedPayment };
}

export async function printRetailReceipt({ invoice = null, sale = null, payment = null, provisional = false } = {}) {
  if (provisional) {
    const bodyHtml = buildRetailReceiptHtml({ invoice, sale, payment, provisional: true });
    return printHtmlDocument({ title: 'Provisional Customer Copy', bodyHtml });
  }
  const rel = resolveRetailRelatedRecords({ invoice, sale });
  const bodyHtml = buildRetailReceiptHtml({
    invoice: rel.invoice,
    sale: rel.sale,
    payment: payment || rel.payment
  });
  const title = (rel.invoice && (rel.invoice.invoiceNumber || rel.invoice.invoice_number))
    || (rel.sale && (rel.sale.saleNumber || rel.sale.sale_number))
    || 'Retail Tax Invoice';
  return printHtmlDocument({ title, bodyHtml });
}
