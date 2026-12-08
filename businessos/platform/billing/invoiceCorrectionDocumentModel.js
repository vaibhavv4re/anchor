/**
 * Statutory correction documents for post-issuance invoice corrections.
 *
 * GST food invoices use Section 34 CGST credit/debit notes (Rule 53(1A)).
 * Maharashtra liquor VAT notes use the price/tax split required by MVAT
 * Section 63(6). These are separate document series and are never combined.
 *
 * Document numbering is allocated by a tenant-scoped database RPC. The
 * statutory document is not issued while offline because a local sequence
 * cannot guarantee uniqueness across cashier devices.
 */
import { offlineStore } from '../offline_store/offlineStore.js';

const money = value => Math.round((Number(value) || 0) * 100) / 100;
const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[ch]));

class InvoiceCorrectionDocumentModel {
  _gateway() {
    return typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform
      ? window.__APP__.platform.dataGateway || null : null;
  }

  _financialYear(date = new Date()) {
    const year = date.getFullYear();
    const start = date.getMonth() >= 3 ? year : year - 1;
    return start + '-' + String(start + 1).slice(-2);
  }

  _gstCreditNoteOuterDeadline(invoiceDate) {
    const source = new Date(invoiceDate || Date.now());
    const startYear = source.getMonth() >= 3 ? source.getFullYear() : source.getFullYear() - 1;
    return new Date(startYear + 1, 10, 30, 23, 59, 59, 999);
  }

  async _allocateNumber(tenantId, series, financialYear) {
    const gateway = this._gateway();
    if (!gateway || typeof gateway.rpc !== 'function') {
      throw new Error('CORRECTION_DOCUMENT_NUMBER_SERVICE_UNAVAILABLE');
    }
    const response = await gateway.rpc('allocate_invoice_correction_document_number', {
      p_tenant_id: tenantId,
      p_document_series: series,
      p_financial_year: financialYear
    });
    if (!response || response.success !== true || !response.data) {
      throw new Error('CORRECTION_DOCUMENT_NUMBER_ALLOCATION_FAILED: ' +
        (response && response.error ? response.error : 'Database sequence service unavailable'));
    }
    return String(response.data);
  }

  async createDocuments({
    correction, invoices = [], recipient = {}, issuedBy = '', tenantId = '',
    taxIncidenceNotPassedOn = false
  } = {}) {
    if (!correction || !correction.id || !tenantId) throw new Error('CORRECTION_DOCUMENT_CONTEXT_REQUIRED');
    if (!Array.isArray(invoices) || !invoices.length) throw new Error('ORIGINAL_INVOICE_REFERENCE_REQUIRED');

    const config = invoices[0].taxConfigurationSnapshot;
    if (!config || typeof config !== 'object') throw new Error('ORIGINAL_TAX_CONFIGURATION_SNAPSHOT_REQUIRED');
    const gstRegistration = config.gstRegistration || {};
    const barConfig = config.barBilling || {};
    const supplierAddress = gstRegistration.address || invoices[0].address || '';
    const supplierName = gstRegistration.legalName || invoices[0].restaurantName || '';
    const recipientName = String(recipient.name || '').trim();
    const recipientAddress = String(recipient.address || '').trim();
    const recipientGstin = String(recipient.gstin || '').trim().toUpperCase();
    const recipientState = String(recipient.state || '').trim();
    const recipientStateCode = String(recipient.stateCode || (recipientGstin ? recipientGstin.slice(0, 2) : '')).trim();
    if (!recipientName) throw new Error('CORRECTION_RECIPIENT_NAME_REQUIRED');
    if (recipientGstin && !/^[0-9A-Z]{15}$/.test(recipientGstin)) throw new Error('INVALID_RECIPIENT_GSTIN');
    if (!recipientAddress || !recipientState || !/^\d{2}$/.test(recipientStateCode)) {
      throw new Error('CORRECTION_RECIPIENT_ADDRESS_AND_STATE_REQUIRED');
    }
    if (recipientGstin && recipientGstin.slice(0, 2) !== recipientStateCode) {
      throw new Error('RECIPIENT_GSTIN_STATE_CODE_MISMATCH');
    }
    if (!String(issuedBy || '').trim()) throw new Error('AUTHORISED_SIGNATORY_REQUIRED');

    const adjustments = Array.isArray(correction.taxAdjustments) ? correction.taxAdjustments : [];
    const prepared = [];
    const issuedAt = new Date().toISOString();
    const financialYear = this._financialYear(new Date(issuedAt));

    // Validate all source references and supplier identities before allocating
    // any serial numbers. Tax adjustments and non-taxable service-charge
    // adjustments are always separate documents, even when they arise together.
    for (const adjustment of adjustments) {
      const fiscalClass = String(adjustment.fiscalClass || '').toUpperCase();
      if (!['FOOD', 'BAR'].includes(fiscalClass)) continue;
      const taxableDelta = money(adjustment.taxableDelta);
      const taxDelta = money(adjustment.taxDelta);
      const serviceChargeDelta = money(adjustment.serviceChargeDelta);
      const sourceInvoice = invoices.find(inv => String(inv.billClass || '').toUpperCase() === fiscalClass);
      if (!sourceInvoice || !sourceInvoice.invoiceNumber) {
        throw new Error('SOURCE_' + fiscalClass + '_INVOICE_REFERENCE_REQUIRED');
      }
      const sourceInvoiceDate = sourceInvoice.issuedAt || sourceInvoice.createdAt || sourceInvoice.created_at || '';
      if (!sourceInvoiceDate || !Number.isFinite(new Date(sourceInvoiceDate).getTime())) {
        throw new Error('SOURCE_' + fiscalClass + '_INVOICE_DATE_REQUIRED');
      }
      const sourceInvoiceDate = sourceInvoice.issuedAt || sourceInvoice.createdAt || sourceInvoice.created_at || '';
      if (!sourceInvoiceDate || !Number.isFinite(new Date(sourceInvoiceDate).getTime())) {
        throw new Error('SOURCE_' + fiscalClass + '_INVOICE_DATE_REQUIRED');
      }

      const isGst = fiscalClass === 'FOOD';
      const supplierGstin = String(gstRegistration.gstin || sourceInvoice.gstin || '').trim().toUpperCase();
      const barSupplierName = barConfig.separateExciseLicence && barConfig.licenceName ? barConfig.licenceName : supplierName;
      const barSupplierAddress = barConfig.separateExciseLicence && barConfig.address ? barConfig.address : supplierAddress;
      const supplierVatTin = String(barConfig.vatTin || sourceInvoice.vatTin || '').trim();

      if (Math.abs(taxableDelta) >= 0.01 || Math.abs(taxDelta) >= 0.01) {
        const fiscalTotalDelta = money(taxableDelta + taxDelta);
        if (Math.abs(fiscalTotalDelta) < 0.01) {
          throw new Error('FISCAL_CORRECTION_NET_ZERO_REQUIRES_MANUAL_REVIEW');
        }
        if (isGst && (!supplierName || !supplierAddress || !/^[0-9A-Z]{15}$/.test(supplierGstin))) {
          throw new Error('VALID_GST_SUPPLIER_IDENTITY_REQUIRED');
        }
        if (!isGst && (!barSupplierName || !barSupplierAddress || !supplierVatTin)) {
          throw new Error('MAHARASHTRA_VAT_SUPPLIER_IDENTITY_REQUIRED');
        }
        const direction = fiscalTotalDelta < 0 ? 'CREDIT' : 'DEBIT';
        prepared.push({
          kind: 'FISCAL', adjustment, fiscalClass, taxableDelta, taxDelta,
          serviceChargeDelta: 0, totalDelta: fiscalTotalDelta, isGst, direction,
          series: isGst
            ? (direction === 'CREDIT' ? 'GSCN' : 'GSDN')
            : (direction === 'CREDIT' ? 'MVCN' : 'MVDN'),
          sourceInvoice, sourceInvoiceDate, supplierGstin, barSupplierName, barSupplierAddress, supplierVatTin
        });
      }

      if (Math.abs(serviceChargeDelta) >= 0.01) {
        if (!supplierName || !supplierAddress) throw new Error('CORRECTION_SUPPLIER_IDENTITY_REQUIRED');
        const direction = serviceChargeDelta < 0 ? 'CREDIT' : 'DEBIT';
        prepared.push({
          kind: 'SERVICE_CHARGE', adjustment, fiscalClass,
          taxableDelta: 0, taxDelta: 0, serviceChargeDelta,
          totalDelta: serviceChargeDelta, isGst, direction,
          series: direction === 'CREDIT' ? 'SCAN' : 'SCDN',
          sourceInvoice, sourceInvoiceDate, supplierGstin, barSupplierName, barSupplierAddress, supplierVatTin
        });
      }
    }

    if (!prepared.length) throw new Error('NO_FISCAL_CORRECTION_DOCUMENT_REQUIRED');
    const documents = [];
    for (const entry of prepared) {
      const {
        kind, adjustment, fiscalClass, taxableDelta, taxDelta, serviceChargeDelta,
        totalDelta, isGst, direction, series, sourceInvoice, sourceInvoiceDate, supplierGstin,
        barSupplierName, barSupplierAddress, supplierVatTin
      } = entry;
      const isServiceChargeOnly = kind === 'SERVICE_CHARGE';
      const seriesNo = await this._allocateNumber(tenantId, series, financialYear);
      const taxLineDeltas = isServiceChargeOnly ? [] : (Array.isArray(adjustment.taxLineAdjustments)
        ? adjustment.taxLineAdjustments.map(line => ({
          type: String(line.type || ''),
          rate: Number(line.rate) || 0,
          amount: Math.abs(money(line.amountDelta))
        })).filter(line => line.amount > 0) : []);
      const gstOuterDeadline = !isServiceChargeOnly && isGst && direction === 'CREDIT'
        ? this._gstCreditNoteOuterDeadline(sourceInvoiceDate) : null;
      const documentType = isServiceChargeOnly
        ? (direction === 'CREDIT' ? 'SERVICE_CHARGE_CREDIT_ADJUSTMENT' : 'SERVICE_CHARGE_DEBIT_ADJUSTMENT')
        : isGst
          ? (direction === 'CREDIT' ? 'GST_CREDIT_NOTE' : 'GST_DEBIT_NOTE')
          : (direction === 'CREDIT' ? 'MAHARASHTRA_VAT_CREDIT_NOTE' : 'MAHARASHTRA_VAT_DEBIT_NOTE');
      const documentTitle = isServiceChargeOnly
        ? (direction === 'CREDIT' ? 'SERVICE CHARGE CREDIT ADJUSTMENT' : 'SERVICE CHARGE DEBIT ADJUSTMENT')
        : isGst
          ? (direction === 'CREDIT' ? 'GST CREDIT NOTE' : 'GST DEBIT NOTE')
          : (direction === 'CREDIT' ? 'MAHARASHTRA VAT CREDIT NOTE' : 'MAHARASHTRA VAT DEBIT NOTE');
      documents.push({
        id: 'ICD-' + correction.id + '-' + fiscalClass + '-' + kind,
        tenantId, tenant_id: tenantId,
        correctionId: correction.id,
        documentType, documentTitle,
        fiscalClass, direction, documentNumber: seriesNo, financialYear,
        issuedAt, issuedBy: String(issuedBy || ''),
        originalInvoiceNumber: sourceInvoice.invoiceNumber,
        originalInvoiceDate: sourceInvoiceDate,
        supplier: {
          name: isGst || isServiceChargeOnly ? supplierName : barSupplierName,
          address: isGst || isServiceChargeOnly ? supplierAddress : barSupplierAddress,
          gstin: !isServiceChargeOnly && isGst ? supplierGstin : '',
          vatTin: !isServiceChargeOnly && !isGst ? supplierVatTin : ''
        },
        recipient: {
          name: recipientName, address: recipientAddress,
          gstin: recipientGstin, state: recipientState, stateCode: recipientStateCode
        },
        reason: correction.reason,
        lines: isServiceChargeOnly ? [] : (correction.lineChanges || []).filter(line =>
          String(line.fiscalClass || '').toUpperCase() === fiscalClass
        ),
        priceComponent: Math.abs(taxableDelta),
        taxComponent: Math.abs(taxDelta),
        serviceChargeComponent: Math.abs(serviceChargeDelta),
        taxableValue: Math.abs(taxableDelta),
        taxLines: taxLineDeltas,
        taxAmount: Math.abs(taxDelta),
        totalAdjustment: Math.abs(totalDelta),
        legalBasis: isServiceChargeOnly
          ? 'Internal non-taxable service-charge allocation adjustment; not a GST or Maharashtra VAT credit/debit note'
          : isGst
            ? 'CGST Act, 2017 Section 34; CGST Rules, 2017 Rule 53(1A)'
            : 'Maharashtra Value Added Tax Act, 2002 Section 63(6)',
        gstCreditNoteOuterDeadline: gstOuterDeadline ? gstOuterDeadline.toISOString() : null,
        outputTaxAdjustmentStatus: !isServiceChargeOnly && isGst && direction === 'CREDIT'
          ? (gstOuterDeadline && new Date(issuedAt) > gstOuterDeadline
            ? 'DEADLINE_PASSED_NO_OUTPUT_TAX_REDUCTION'
            : (taxIncidenceNotPassedOn ? 'ELIGIBILITY_ASSERTED_TAX_RETURN_ENTRY_REQUIRED' : 'NO_OUTPUT_TAX_REDUCTION_CLAIMED'))
          : 'NOT_APPLICABLE',
        status: 'GENERATED_PENDING_SIGNATURE',
        signatureStatus: 'MANUAL_SIGNATURE_REQUIRED'
      });
    }
    return documents;
  }

  getForSession(sessionId, tenantId) {
    return (offlineStore.getCollection('invoice_corrections') || [])
      .map(row => {
        const payload = row && row.data && typeof row.data === 'object' ? row.data : {};
        return { ...payload, ...row,
          tenantId: row.tenantId || row.tenant_id || payload.tenantId || payload.tenant_id,
          sessionId: row.sessionId || row.session_id || payload.sessionId || payload.session_id,
          correctionDocuments: row.correctionDocuments || payload.correctionDocuments || []
        };
      })
      .filter(row => (row.tenantId || row.tenant_id) === tenantId && (row.sessionId || row.session_id) === sessionId)
      .flatMap(row => row.correctionDocuments || []);
  }

  buildPrintHtml(document) {
    const moneyText = value => '₹' + Number(value || 0).toFixed(2);
    const lines = (document.lines || []).map(line =>
      '<tr><td>' + esc(line.itemName) + '</td><td>' + Number(line.quantity || 0) +
      '</td><td>' + moneyText(line.originalUnitPrice) + '</td><td>' +
      moneyText(line.correctedUnitPrice) + '</td></tr>'
    ).join('');
    const taxes = (document.taxLines || []).map(line =>
      '<div class="row"><span>' + esc(line.type) + ' (' + Number(line.rate || 0) +
      '%)</span><strong>' + moneyText(line.amount) + '</strong></div>'
    ).join('');
    const supplierId = String(document.documentType || '').startsWith('SERVICE_CHARGE_')
      ? 'Internal non-taxable adjustment'
      : document.fiscalClass === 'FOOD'
        ? 'GSTIN: ' + esc(document.supplier.gstin)
        : 'Maharashtra VAT TIN: ' + esc(document.supplier.vatTin);
    return '<article class="correction-note">' +
      '<h1>' + esc(document.documentTitle) + '</h1>' +
      '<h2>' + esc(document.supplier.name) + '</h2><p>' + esc(document.supplier.address) +
      '</p><p>' + supplierId + '</p><hr/>' +
      '<div class="row"><span>Document No.</span><strong>' + esc(document.documentNumber) + '</strong></div>' +
      '<div class="row"><span>Issue date</span><strong>' + esc(new Date(document.issuedAt).toLocaleString()) + '</strong></div>' +
      '<div class="row"><span>Original invoice</span><strong>' + esc(document.originalInvoiceNumber) + '</strong></div>' +
      '<div class="row"><span>Original invoice date</span><strong>' + esc(document.originalInvoiceDate) + '</strong></div>' +
      '<h3>Recipient</h3><p>' + esc(document.recipient.name) + '</p><p>' +
      esc(document.recipient.address) + '</p><p>' + esc(document.recipient.gstin || 'Unregistered recipient') + '</p><p>' +
      esc([document.recipient.state, document.recipient.stateCode].filter(Boolean).join(' · ')) + '</p>' +
      '<h3>Reason</h3><p>' + esc(document.reason) + '</p>' +
      '<table><thead><tr><th>Item</th><th>Qty</th><th>Original rate</th><th>Corrected rate</th></tr></thead><tbody>' +
      lines + '</tbody></table><hr/>' +
      '<div class="row"><span>Price / taxable value adjustment</span><strong>' + moneyText(document.priceComponent) + '</strong></div>' +
      taxes +
      '<div class="row"><span>Tax component adjustment</span><strong>' + moneyText(document.taxComponent) + '</strong></div>' +
      (document.serviceChargeComponent ? '<div class="row"><span>Service charge adjustment</span><strong>' + moneyText(document.serviceChargeComponent) + '</strong></div>' : '') +
      '<div class="row total"><span>Total adjustment (' + esc(document.direction) + ')</span><strong>' + moneyText(document.totalAdjustment) + '</strong></div>' +
      '<p class="legal">' + esc(document.legalBasis) + '</p>' +
      (String(document.documentType || '').startsWith('GST_') ? '<p class="legal">GST output-tax adjustment eligibility is subject to Section 34(2) conditions and return reporting. The outer statutory date for reducing output tax is ' + esc(document.gstCreditNoteOuterDeadline || '') + '; an earlier annual-return filing may shorten this deadline. This document does not itself amend a filed return.</p>' : '') +
      '<p class="signature">Authorised signatory: ' + esc(document.issuedBy) + '</p>' +
      '<p class="legal">This document is generated by Anchor and requires signature by the supplier or an authorised representative before being treated as issued.</p>' +
      '<p class="signature">Signature: ______________________________</p></article>';
  }
}

export const invoiceCorrectionDocumentModel = new InvoiceCorrectionDocumentModel();
