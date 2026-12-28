/**
 * BusinessOS Platform - Dedicated GST Tax Invoice Engine (PD-010 & PD-012)
 * Manages financial year sequence (INV/26-27/1042), invoice issuance, and immutable tax invoice records.
 * Independent of paymentModel to maintain clean financial separation.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { billRevisionModel } from './billRevisionModel.js';
import { tenantModel } from '../tenant/tenantModel.js';
import { taxConfigurationModel } from '../accounting/taxConfigurationModel.js';
import { runtimeConfig } from '../cloud/runtimeConfig.js';

const roundInvoiceMoney = value => Math.round((Number(value) || 0) * 100) / 100;

export function calculateSplitInvoiceTotals(foodSection = {}, barSection = {}, serviceChargeAmount = 0) {
  const foodSectionTotal = Number(foodSection.sectionTotal) || 0;
  const barSectionTotal = Number(barSection.sectionTotal) || 0;
  const alreadyInFood = Number(foodSection.serviceChargeAmount) || 0;
  const alreadyInBar = Number(barSection.serviceChargeAmount) || 0;
  const additionalCharge = Math.max(0, (Number(serviceChargeAmount) || 0) - alreadyInFood - alreadyInBar);
  const foodBase = Math.max(0, Number(foodSection.taxableAmount ?? foodSection.subtotal) || 0);
  const barBase = Math.max(0, Number(barSection.taxableAmount ?? barSection.subtotal) || 0);
  const combinedBase = foodBase + barBase;
  const foodAdditional = combinedBase > 0
    ? roundInvoiceMoney(additionalCharge * (foodBase / combinedBase))
    : additionalCharge;
  const barAdditional = roundInvoiceMoney(additionalCharge - foodAdditional);
  const foodServiceChargeAmount = roundInvoiceMoney(alreadyInFood + foodAdditional);
  const barServiceChargeAmount = roundInvoiceMoney(alreadyInBar + barAdditional);
  const foodGrandTotal = roundInvoiceMoney(foodSectionTotal + foodAdditional);
  const barGrandTotal = roundInvoiceMoney(barSectionTotal + barAdditional);
  return {
    foodGrandTotal,
    barGrandTotal,
    combinedGrandTotal: roundInvoiceMoney(foodGrandTotal + barGrandTotal),
    foodServiceChargeAmount,
    barServiceChargeAmount
  };
}

export function applySplitInvoiceRoundOff(splitTotals = {}, roundOffAmount = 0) {
  const roundOff = roundInvoiceMoney(Math.max(0, Number(roundOffAmount) || 0));
  const foodGrandTotal = roundInvoiceMoney((Number(splitTotals.foodGrandTotal) || 0) + roundOff);
  const barGrandTotal = roundInvoiceMoney(Number(splitTotals.barGrandTotal) || 0);
  return {
    ...splitTotals,
    foodGrandTotal,
    barGrandTotal,
    roundOffAmount: roundOff,
    combinedGrandTotal: roundInvoiceMoney(foodGrandTotal + barGrandTotal)
  };
}

function allocateSectionDiscountRecords(records = [], sectionDiscount = 0, totalDiscount = 0) {
  const source = Array.isArray(records) ? records : [];
  const sectionAmount = roundInvoiceMoney(sectionDiscount);
  const totalAmount = roundInvoiceMoney(totalDiscount);
  if (!source.length || sectionAmount <= 0 || totalAmount <= 0) return [];
  let allocated = 0;
  return source.map((record, index) => {
    const original = Number(record.discountAmount) || 0;
    const amount = index === source.length - 1
      ? roundInvoiceMoney(sectionAmount - allocated)
      : roundInvoiceMoney(sectionAmount * (original / totalAmount));
    allocated = roundInvoiceMoney(allocated + amount);
    return { ...record, discountAmount: amount, allocatedSectionDiscount: true };
  }).filter(record => record.discountAmount > 0);
}

export function buildSplitInvoicePrintDocuments(invoices = [], fallback = {}) {
  return (Array.isArray(invoices) ? invoices : [])
    .filter(invoice => invoice && (invoice.billClass === 'FOOD' || invoice.billClass === 'BAR'))
    .map(invoice => ({
      name: invoice.restaurantName || fallback.restaurantName || 'Anchor Bistro & Cafe',
      gstin: invoice.gstin || fallback.gstin || '',
      fssai: invoice.fssaiLicense || fallback.fssai || '',
      address: invoice.address || fallback.address || '',
      phone: invoice.phone || fallback.phone || '',
      title: invoice.documentTitle || (invoice.billClass === 'BAR' ? 'BAR BILL (EXCISE VAT)' : 'TAX INVOICE (RESTAURANT)'),
      invoiceNo: invoice.invoiceNumber || invoice.invoice_number || '—',
      isDraft: false,
      tableNo: invoice.tableNumber ?? fallback.tableNo,
      tableCode: invoice.tableCode || fallback.tableCode || '',
      waiterName: invoice.waiterName || fallback.waiterName || 'Staff',
      isPaid: !!fallback.isPaid,
      sections: [],
      items: Array.isArray(invoice.items) ? invoice.items : [],
      grossSales: Number(invoice.grossSales ?? invoice.subtotal ?? 0) || 0,
      discountsTotal: Number(invoice.discountsTotal || 0) || 0,
      discountRecords: Array.isArray(invoice.discountRecords) ? invoice.discountRecords : [],
      taxableAmount: Number(invoice.taxableAmount ?? 0) || 0,
      taxLines: Array.isArray(invoice.taxLines) ? invoice.taxLines : [],
      charges: Array.isArray(invoice.charges) ? invoice.charges : [],
      serviceCharge: Number(invoice.serviceChargeAmount || 0) || 0,
      roundOffAmount: Number(invoice.roundOffAmount || 0) || 0,
      docTotal: Number(invoice.grandTotal ?? invoice.sectionTotal ?? 0) || 0,
      barInvoiceNo: null,
      settlementId: invoice.settlementId || invoice.correlationId || fallback.settlementId || null
    }));
}

class InvoiceModel {
  constructor() {
    this._initSeedData();
  }

  _initSeedData() {
    if (!offlineStore.getCollection('invoices')) {
      offlineStore.setCollection('invoices', []);
    }
  }

  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
  }

  _getTenantId(providedTenantId = null) {
    if (providedTenantId) return providedTenantId;
    if (typeof sessionStorage !== 'undefined') {
      try {
        const session = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        return session.tenantId || 'tenant_h0qc7wf';
      } catch (_) {}
    }
    return 'tenant_h0qc7wf';
  }

  /**
   * Derive current Indian Financial Year string (e.g. "2026-27")
   */
  getCurrentFinancialYear(dateObj = new Date()) {
    const month = dateObj.getMonth(); // 0-indexed (0=Jan, 3=Apr)
    const year = dateObj.getFullYear();

    let startYear, endYear;
    if (month >= 3) {
      startYear = year;
      endYear = year + 1;
    } else {
      startYear = year - 1;
      endYear = year;
    }
    return `${startYear}-${String(endYear).slice(-2)}`;
  }

  /**
   * Generates the next sequential tax invoice number (e.g., INV/26-27/1042).
   * @param {string} series Prefix series (default 'POS')
   * @param {string|null} tenantId 
   * @returns {Object} { financialYear, invoiceSeries, invoiceSequence, invoiceNumber }
   */
  generateNextInvoiceSequence(series = 'POS', tenantId = null, sequenceDate = new Date()) {
    const targetTenantId = this._getTenantId(tenantId);
    const invoices = this.getAllInvoices(targetTenantId);
    const revisions = offlineStore.getCollection('bill_revisions') || [];
    
    const fy = this.getCurrentFinancialYear(sequenceDate instanceof Date ? sequenceDate : new Date(sequenceDate));
    const fyShort = fy.replace('20', '').replace('-20', '-'); // e.g. "26-27"

    // Per-series suffix. Retail (Wine Store) numbers its fiscal documents in an
    // isolated INV/<fy>/<seq>R sequence so they can never collide with restaurant
    // POS numbers. Any non-POS series reserves the 'R' suffix; POS stays bare.
    const seriesSuffix = series === 'POS' || !series ? '' : 'R';
    const numRe = new RegExp('(\\d+)' + seriesSuffix + '$');

    const existingNumberSet = new Set();
    let maxSeq = 1000;

    [...invoices, ...revisions].forEach(r => {
      const inv = r.invoiceNumber || r.invoice_number;
      if (inv) {
        existingNumberSet.add(inv);
        // Fold into this series' max only when the number belongs to this series:
        // a suffixed series keeps only trailing-<suffix> numbers; POS skips any
        // number ending in the reserved 'R' suffix.
        const belongs = seriesSuffix ? inv.endsWith(seriesSuffix) : !/R$/.test(inv);
        if (!belongs) return;
        const match = inv.match(numRe);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSeq) maxSeq = num;
        }
      }
    });

    let nextSeq = maxSeq + 1;
    let invNo = `INV/${fyShort}/${nextSeq}${seriesSuffix}`;

    // Collision Resolution: Ensure invNo is strictly unassigned
    while (existingNumberSet.has(invNo)) {
      nextSeq++;
      invNo = `INV/${fyShort}/${nextSeq}${seriesSuffix}`;
    }

    return {
      financialYear: fy,
      invoiceSeries: series,
      invoiceSequence: nextSeq,
      invoiceNumber: invNo
    };
  }

  /**
   * Retrieve all issued tax invoices for a tenant
   */
  getAllInvoices(tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const all = offlineStore.getCollection('invoices') || [];
    return all.filter(i => !targetTenantId || i.tenantId === targetTenantId || i.tenant_id === targetTenantId);
  }

  /**
   * Retrieve tax invoice by invoiceNumber or sessionId
   */
  getInvoiceForSession(sessionId, tenantId = null) {
    const invoices = this.getAllInvoices(tenantId);
    return invoices.find(i => i.sessionId === sessionId || i.session_id === sessionId) || null;
  }

  /**
   * All invoices for a session (returns both records when a bill was split into
   * a FOOD/GST invoice and a BAR/VAT invoice sharing one settlement).
   */
  getAllInvoicesForSession(sessionId, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    return this.getAllInvoices(targetTenantId)
      .filter(i => i.sessionId === sessionId || i.session_id === sessionId);
  }

  /** True when a revision's engine-provided fiscalSections carry BOTH a
   *  non-empty FOOD and a non-empty BAR section (mixed Food+Bar bill). */
  _hasMixedFiscalSections(rev) {
    const sections = Array.isArray(rev && rev.fiscalSections) ? rev.fiscalSections : [];
    const foodSec = sections.find(s => s && s.section === 'FOOD' && Array.isArray(s.items) && s.items.length);
    const barSec = sections.find(s => s && s.section === 'BAR' && Array.isArray(s.items) && s.items.length);
    return !!(foodSec && barSec);
  }

  /**
   * Issue a Food/Bar SPLIT: two linked fiscal documents for one settled table.
   *   - FOOD invoice: GST tax invoice (restaurant GSTIN / letterhead).
   *   - BAR invoice:  Excise-VAT bill; when a separate licence is configured in
   *     Tax Setup it is printed under that bar identity, otherwise the restaurant
   *     identity is reused. Both carry the combined payable + a cross-reference.
   * Idempotent: re-issues return the already-created pair. A session with no BAR
   * items falls back to a single consolidated invoice. Both records share one
   * `settlementId` so a single payment reconciles the two documents.
   * Now the DEFAULT issue path for mixed bills: issueInvoice() routes here, so
   * the cashier never selects a split. `_skipMixedRouting` is the internal flag
   * that lets the single-document fallback call issueInvoice without re-entering
   * the mixed-bill routing (prevents any delegation loop).
   * @returns {Object} { settlementId, combinedGrandTotal, foodInvoice, barInvoice, invoices[] }
   */
  async issueSplitInvoices({ sessionId, cashierId = 'emp-cashier', cashierName = 'Cashier', tenantId = null, _skipMixedRouting = false, _deferCloudSync = false } = {}) {
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) {
      await dg.getCollection('bill_revisions', targetTenantId);
      await dg.getCollection('invoices', targetTenantId);
    }
    const existing = this.getAllInvoicesForSession(sessionId, targetTenantId)
      .filter(i => i.billClass === 'FOOD' || i.billClass === 'BAR');
    const existingFood = existing.find(i => i.billClass === 'FOOD') || null;
    const existingBar = existing.find(i => i.billClass === 'BAR') || null;

    const rev = billRevisionModel.getLatestRevisionForSession(sessionId, targetTenantId);
    if (!rev) return await this.issueInvoice({ sessionId, cashierId, cashierName, tenantId: targetTenantId, _skipMixedRouting: true });
    if (existingFood && existingBar) {
      if ((existingFood.revisionId && existingFood.revisionId !== rev.id)
        || (existingBar.revisionId && existingBar.revisionId !== rev.id)) {
        throw new Error('SPLIT_INVOICE_REVISION_MISMATCH: existing fiscal pair belongs to a different bill revision');
      }
      if (!dg?.authoritativeMode && !_deferCloudSync && runtimeConfig.isServerWritesEnabled()) {
        const dg = this._getDataGateway();
        this._syncSplitInvoicesToCloud(
          dg, [], existingFood, existingBar, targetTenantId,
          existingFood.settlementId || existingFood.correlationId || rev.correlationId
        );
      }
      return this._describeSplit(existing);
    }

    const sections = Array.isArray(rev.fiscalSections) ? rev.fiscalSections : [];
    const foodSec = sections.find(s => s && s.section === 'FOOD' && Array.isArray(s.items) && s.items.length);
    const barSec = sections.find(s => s && s.section === 'BAR' && Array.isArray(s.items) && s.items.length);

    // No bar (or no food) -> a single consolidated GST invoice is correct.
    if (!barSec || !foodSec) {
      const inv = await this.issueInvoice({ sessionId, cashierId, cashierName, tenantId: targetTenantId, _skipMixedRouting: true });
      return { settlementId: inv.correlationId, combinedGrandTotal: inv.grandTotal, foodInvoice: inv, barInvoice: null, invoices: [inv] };
    }

    const primaryTenant = tenantModel.getPrimaryTenant() || {};
    const barCfg = taxConfigurationModel.getBarBillingConfig(targetTenantId);
    if ((existingFood && ((existingFood.revisionId && existingFood.revisionId !== rev.id)
        || (existingFood.billNumber && rev.billNumber && existingFood.billNumber !== rev.billNumber)))
      || (existingBar && ((existingBar.revisionId && existingBar.revisionId !== rev.id)
        || (existingBar.billNumber && rev.billNumber && existingBar.billNumber !== rev.billNumber)))) {
      throw new Error('SPLIT_INVOICE_REVISION_MISMATCH: refusing to combine fiscal documents from different bill revisions');
    }
    const settlementId = (existingFood && (existingFood.settlementId || existingFood.correlationId))
      || (existingBar && (existingBar.settlementId || existingBar.correlationId))
      || rev.correlationId
      || ('SETTLE-' + Math.floor(10000 + Math.random() * 90000));
    const serviceChargeAmount = Number(rev.serviceChargeAmount || 0)
      || (Array.isArray(rev.charges) ? rev.charges : [])
        .filter(charge => String(charge.type || '').toUpperCase() === 'SERVICE_CHARGE')
        .reduce((sum, charge) => sum + (Number(charge.amount) || 0), 0);
    const splitTotals = calculateSplitInvoiceTotals(foodSec, barSec, serviceChargeAmount);
    const combinedGrandTotal = roundInvoiceMoney(rev.grandTotal ?? splitTotals.combinedGrandTotal);
    const roundedSplitTotals = applySplitInvoiceRoundOff(splitTotals, rev.roundOffAmount || 0);
    const roundOffAmount = roundedSplitTotals.roundOffAmount;
    let foodGrandTotal = roundedSplitTotals.foodGrandTotal;
    let barGrandTotal = roundedSplitTotals.barGrandTotal;
    let foodServiceChargeAmount = splitTotals.foodServiceChargeAmount;
    let barServiceChargeAmount = splitTotals.barServiceChargeAmount;

    // Recovery must preserve the already-issued document byte-for-byte and
    // assign the remaining payable to the missing fiscal document. This matters
    // when the original attempt failed between FOOD and BAR persistence.
    if (existingFood && !existingBar) {
      const issuedFoodTotal = Number(existingFood.grandTotal ?? existingFood.sectionTotal);
      if (!Number.isFinite(issuedFoodTotal)) throw new Error('EXISTING_FOOD_INVOICE_TOTAL_MISSING');
      barGrandTotal = roundInvoiceMoney(combinedGrandTotal - issuedFoodTotal);
      barServiceChargeAmount = roundInvoiceMoney(barGrandTotal - (Number(barSec.sectionTotal) - (Number(barSec.serviceChargeAmount) || 0)));
    } else if (existingBar && !existingFood) {
      const issuedBarTotal = Number(existingBar.grandTotal ?? existingBar.sectionTotal);
      if (!Number.isFinite(issuedBarTotal)) throw new Error('EXISTING_BAR_INVOICE_TOTAL_MISSING');
      foodGrandTotal = roundInvoiceMoney(combinedGrandTotal - issuedBarTotal);
      foodServiceChargeAmount = roundInvoiceMoney(foodGrandTotal - roundOffAmount - (Number(foodSec.sectionTotal) - (Number(foodSec.serviceChargeAmount) || 0)));
    } else if (Math.abs(roundInvoiceMoney(splitTotals.combinedGrandTotal + roundOffAmount) - combinedGrandTotal) > 0.001) {
      throw new Error('SPLIT_INVOICE_TOTAL_MISMATCH: fiscal sections do not reconcile to the finalized bill revision');
    }

    if (foodGrandTotal < -0.01 || barGrandTotal < -0.01
      || foodServiceChargeAmount < -0.01 || barServiceChargeAmount < -0.01) {
      throw new Error('SPLIT_INVOICE_RECOVERY_NEGATIVE_REMAINDER');
    }

    const withServiceCharge = (sourceCharges, amount) => {
      const charges = (Array.isArray(sourceCharges) ? sourceCharges : [])
        .filter(charge => String(charge.type || '').toUpperCase() !== 'SERVICE_CHARGE');
      if (amount > 0) charges.push({
        type: 'SERVICE_CHARGE',
        rate: Number(rev.serviceChargePercent) || 0,
        amount: roundInvoiceMoney(amount)
      });
      return charges;
    };
    const foodCharges = withServiceCharge(foodSec.charges, foodServiceChargeAmount);
    const barCharges = withServiceCharge(barSec.charges, barServiceChargeAmount);

    const baseMeta = {
      tenantId: targetTenantId, tenant_id: targetTenantId,
      sessionId, session_id: sessionId,
      billNumber: rev.billNumber, revisionId: rev.id, revisionNumber: rev.revisionNumber,
      tableNumber: rev.tableNumber, tableCode: rev.tableCode,
      cashierId, cashierName, waiterId: rev.waiterId, waiterName: rev.waiterName,
      combinedGrandTotal, roundOffAmount, settlementId,
      taxConfigurationSnapshot: taxConfigurationModel.getTaxConfiguration(targetTenantId)
    };

    const parsedSequenceDate = rev.createdAt ? new Date(rev.createdAt) : new Date();
    const sequenceDate = Number.isNaN(parsedSequenceDate.getTime()) ? new Date() : parsedSequenceDate;
    const foodSeq = existingFood ? null : this.generateNextInvoiceSequence('POS', targetTenantId, sequenceDate);
    const foodInvoice = existingFood || {
      ...baseMeta,
      id: 'inv_' + Math.random().toString(36).substring(2, 9),
      billClass: 'FOOD',
      documentTitle: 'TAX INVOICE (RESTAURANT)',
      financialYear: foodSeq.financialYear, invoiceSeries: foodSeq.invoiceSeries,
      invoiceSequence: foodSeq.invoiceSequence, invoiceNumber: foodSeq.invoiceNumber, invoice_number: foodSeq.invoiceNumber,
      items: foodSec.items,
      grossSales: foodSec.subtotal, discountsTotal: foodSec.discounts || 0,
      discountRecords: allocateSectionDiscountRecords(rev.discountRecords || [], foodSec.discounts || 0, rev.discountsTotal || 0),
      taxableAmount: foodSec.taxableAmount, taxLines: foodSec.taxLines || [], charges: foodCharges,
      cgstAmount: foodSec.cgstAmount, sgstAmount: foodSec.sgstAmount, igstAmount: foodSec.igstAmount, vatAmount: 0,
      serviceChargeAmount: foodServiceChargeAmount, roundOffAmount, sectionTotal: foodGrandTotal, grandTotal: foodGrandTotal,
      restaurantName: primaryTenant.name || 'Anchor Bistro & Cafe',
      gstin: primaryTenant.gstin || '29AAAAA0000A1Z5', fssaiLicense: primaryTenant.fssaiLicense || '',
      address: primaryTenant.address || '', phone: primaryTenant.phone || '',
      issuedAt: new Date().toISOString(), createdAt: new Date().toISOString(), status: 'ISSUED', correlationId: settlementId
    };

    const barSeq = existingBar ? null : this.generateNextInvoiceSequence('BAR', targetTenantId, sequenceDate);
    const barInvoice = existingBar || {
      ...baseMeta,
      id: 'inv_' + Math.random().toString(36).substring(2, 9),
      billClass: 'BAR',
      documentTitle: 'BAR BILL (EXCISE VAT)',
      financialYear: barSeq.financialYear, invoiceSeries: barSeq.invoiceSeries,
      invoiceSequence: barSeq.invoiceSequence, invoiceNumber: barSeq.invoiceNumber, invoice_number: barSeq.invoiceNumber,
      items: barSec.items,
      grossSales: barSec.subtotal, discountsTotal: barSec.discounts || 0,
      discountRecords: allocateSectionDiscountRecords(rev.discountRecords || [], barSec.discounts || 0, rev.discountsTotal || 0),
      taxableAmount: barSec.taxableAmount, taxLines: barSec.taxLines || [], charges: barCharges,
      cgstAmount: 0, sgstAmount: 0, igstAmount: 0, vatAmount: barSec.vatAmount,
      serviceChargeAmount: barServiceChargeAmount, roundOffAmount: 0, sectionTotal: barGrandTotal, grandTotal: barGrandTotal,
      restaurantName: (barCfg.separateExciseLicence && barCfg.licenceName) ? barCfg.licenceName : (primaryTenant.name || 'Anchor Bistro & Cafe'),
      gstin: (barCfg.separateExciseLicence && barCfg.gstin) ? barCfg.gstin : (primaryTenant.gstin || '29AAAAA0000A1Z5'),
      exciseLicenceNumber: barCfg.separateExciseLicence ? (barCfg.licenceNumber || '') : '',
      fssaiLicense: primaryTenant.fssaiLicense || '',
      address: (barCfg.separateExciseLicence && barCfg.address) ? barCfg.address : (primaryTenant.address || ''),
      phone: primaryTenant.phone || '',
      issuedAt: new Date().toISOString(), createdAt: new Date().toISOString(), status: 'ISSUED', correlationId: settlementId
    };

    // Annotate the FOOD anchor with split metadata so single-record callers
    // (payment modal, register, print preview) can show both numbers and the
    // combined payable without re-querying the pair.
    foodInvoice.split = true;
    foodInvoice.barInvoiceNumber = barInvoice.invoiceNumber;
    barInvoice.split = true;
    barInvoice.foodInvoiceNumber = foodInvoice.invoiceNumber;

    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_issue_split_invoices', {
        p_tenant_id: targetTenantId,
        p_session_id: sessionId,
        p_financial_year: foodInvoice.financialYear || rev.financialYear || this.getCurrentFinancialYear(),
        p_food_payload: foodInvoice,
        p_bar_payload: barInvoice
      });
      const data = response.data || {};
      if (data.success !== true || !data.foodInvoice || !data.barInvoice) {
        throw new Error(data.error || 'RPC_ISSUE_SPLIT_INVOICES_NOT_CONFIRMED');
      }
      await dg.getCollection('invoices', targetTenantId);
      await dg.getCollection('bill_revisions', targetTenantId);
      const persisted = this.getAllInvoicesForSession(sessionId, targetTenantId)
        .filter(invoice => invoice.billClass === 'FOOD' || invoice.billClass === 'BAR');
      const savedFood = persisted.find(invoice => invoice.billClass === 'FOOD');
      const savedBar = persisted.find(invoice => invoice.billClass === 'BAR');
      if (!savedFood || !savedBar) throw new Error('SPLIT_INVOICES_COMMITTED_BUT_NOT_READABLE');
      platformEventBus.publish('invoice:issued', {
        sessionId, tableNumber: baseMeta.tableNumber, settlementId, combinedGrandTotal,
        invoiceNumbers: [savedFood.invoiceNumber, savedBar.invoiceNumber], split: true,
        cashierName, timestamp: savedFood.issuedAt || now, serverPersisted: true
      });
      return this._describeSplit([savedFood, savedBar]);
    }

    // Legacy mode retains local projection and the existing server-write feature flag.
    const allLocalInvoices = offlineStore.getCollection('invoices') || [];
    const additions = [];
    if (!existingFood) additions.push(foodInvoice);
    if (!existingBar) additions.push(barInvoice);
    if (additions.length) offlineStore.setCollection('invoices', allLocalInvoices.concat(additions));
    const atomicCloudIssue = runtimeConfig.isServerWritesEnabled()
      && dg && dg.isOnline === true && typeof dg.rpc === 'function';
    if (!_deferCloudSync && !atomicCloudIssue) {
      await billRevisionModel.markRevisionIssued(sessionId, foodInvoice.invoiceNumber, targetTenantId);
    }

    if (additions.length && !_deferCloudSync) {
      this._syncSplitInvoicesToCloud(dg, additions, foodInvoice, barInvoice, targetTenantId, settlementId);
    }

    platformEventBus.publish('invoice:issued', {
      sessionId, tableNumber: baseMeta.tableNumber, settlementId, combinedGrandTotal,
      invoiceNumbers: [foodInvoice.invoiceNumber, barInvoice.invoiceNumber], split: true,
      cashierName, timestamp: foodInvoice.issuedAt
    });

    return { settlementId, combinedGrandTotal, foodInvoice, barInvoice, invoices: [foodInvoice, barInvoice] };
  }

  /** Normalize already-stored split invoices into the split result shape. */
  _describeSplit(invoices) {
    const foodInvoice = invoices.find(i => i.billClass === 'FOOD') || null;
    const barInvoice = invoices.find(i => i.billClass === 'BAR') || null;
    const anchor = foodInvoice || barInvoice || invoices[0] || {};
    const summedTotal = invoices.reduce((sum, invoice) => sum + (Number(invoice.grandTotal ?? invoice.grand_total) || 0), 0);
    return {
      settlementId: anchor.settlementId || anchor.correlationId || null,
      combinedGrandTotal: Number(anchor.combinedGrandTotal) || summedTotal || Number(anchor.grandTotal) || 0,
      foodInvoice, barInvoice, invoices
    };
  }

  /**
   * Finalize bill revision & Issue official Tax Invoice.
   * Consumes sequential invoice number (e.g., INV/26-27/1042).
   * @param {Object} params { sessionId, revisionId, cashierId, cashierName, tenantId, correlationId }
   * @returns {Object} Tax Invoice Record
   */
  async issueInvoice({ sessionId, revisionId = null, cashierId = 'emp-cashier', cashierName = 'Cashier', tenantId = null, correlationId = null, operationId = null, _skipMixedRouting = false }) {
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    if (dg?.authoritativeMode) {
      await dg.getCollection('bill_revisions', targetTenantId);
      await dg.getCollection('invoices', targetTenantId);
    }
    const sessionInvoices = this.getAllInvoicesForSession(sessionId, targetTenantId);
    const existingInvoice = sessionInvoices.find(i => !['FOOD', 'BAR'].includes(i.billClass))
      || sessionInvoices.find(i => i.billClass === 'FOOD')
      || sessionInvoices[0]
      || null;
    const knownRevision = revisionId
      ? (offlineStore.getCollection('bill_revisions') || []).find(r => r.id === revisionId || r.revisionId === revisionId)
      : billRevisionModel.getLatestRevisionForSession(sessionId, targetTenantId);
    // A mixed bill with an existing fiscal-class invoice must pass through the
    // split recovery path; a legacy consolidated invoice remains untouched.
    if (existingInvoice && (!this._hasMixedFiscalSections(knownRevision)
      || sessionInvoices.some(i => !['FOOD', 'BAR'].includes(i.billClass)))) {
      if (dg?.authoritativeMode && knownRevision) {
        await billRevisionModel.markRevisionIssued(sessionId, existingInvoice.invoiceNumber || existingInvoice.invoice_number, targetTenantId);
      }
      return existingInvoice;
    }

    let cid = correlationId || null;
    const opId = operationId || cid || ('CID-' + Math.floor(10000 + Math.random() * 90000));
    // Do not short-circuit on a previously processed operation when a mixed
    // bill has only one fiscal invoice locally: that is exactly the partial
    // failure case this recovery path must complete.
    if (dg && typeof dg.markOperationProcessed === 'function') {
      dg.markOperationProcessed(opId);
    }

    let latestRevision = revisionId 
      ? (offlineStore.getCollection('bill_revisions') || []).find(r => r.id === revisionId || r.revisionId === revisionId)
      : billRevisionModel.getLatestRevisionForSession(sessionId, targetTenantId);

    if (!latestRevision) {
      const sess = (offlineStore.getCollection('table_sessions') || []).find(s => s.id === sessionId || s.sessionId === sessionId);
      const orders = (offlineStore.getCollection('orders') || []).filter(o => o.sessionId === sessionId || o.session_id === sessionId) || [];
      const items = [];
      orders.forEach(o => (o.items || []).forEach(it => items.push(it)));
      const subtotal = orders.reduce((sum, o) => sum + (parseFloat(o.subtotal || o.totalAmount) || 0), 0) || 500;

      latestRevision = await billRevisionModel.createRevision({
        sessionId,
        tableNumber: sess ? (sess.tableNumber || 1) : 1,
        tableCode: sess ? (sess.tableCode || 'T-01') : 'T-01',
        items,
        subtotal,
        waiterId: sess ? (sess.assignedWaiterId || 'emp-waiter') : 'emp-waiter',
        waiterName: 'Staff',
        includeServiceCharge: true,
        billingSource: 'CASHIER'
      });
    }

    // Auto-split default: a mixed Food+Bar bill always issues the linked
    // FOOD(GST) + BAR(VAT) invoice pair behind the one consolidated guest
    // document. The cashier never selects anything; food-only / bar-only /
    // legacy drafts without fiscalSections keep issuing a single invoice.
    if (!_skipMixedRouting && this._hasMixedFiscalSections(latestRevision)) {
      const splitRes = await this.issueSplitInvoices({
        sessionId, cashierId, cashierName, tenantId: targetTenantId, _skipMixedRouting: true
      });
      const anchor = splitRes.foodInvoice || splitRes.barInvoice;
      if (anchor) {
        anchor.split = true;
        anchor.barInvoiceNumber = splitRes.barInvoice ? splitRes.barInvoice.invoiceNumber : null;
        anchor.combinedGrandTotal = splitRes.combinedGrandTotal;
      }
      return anchor;
    }

    if (!cid) {
      cid = (latestRevision && latestRevision.correlationId) ? latestRevision.correlationId : ('CID-' + Math.floor(10000 + Math.random() * 90000));
    }
    const primaryTenant = tenantModel.getPrimaryTenant() || {};
    const seqObj = this.generateNextInvoiceSequence('POS', targetTenantId);
    const now = new Date().toISOString();

    const invoiceRecord = {
      id: 'inv_' + Math.random().toString(36).substring(2, 9),
      tenantId: targetTenantId,
      tenant_id: targetTenantId,
      
      // FY & Sequential Identifiers
      financialYear: seqObj.financialYear,
      invoiceSeries: seqObj.invoiceSeries,
      invoiceSequence: seqObj.invoiceSequence,
      invoiceNumber: seqObj.invoiceNumber,
      invoice_number: seqObj.invoiceNumber,

      // Associated Operational Objects
      sessionId,
      session_id: sessionId,
      billNumber: latestRevision.billNumber,
      revisionId: latestRevision.id,
      revisionNumber: latestRevision.revisionNumber,
      tableNumber: latestRevision.tableNumber,
      tableCode: latestRevision.tableCode,

      // Commercial Financial Breakdown
      grossSales: latestRevision.grossSales || latestRevision.subtotal || 0,
      discountsTotal: latestRevision.discountsTotal || latestRevision.discounts || 0,
      discountRecords: latestRevision.discountRecords || [],
      taxableAmount: latestRevision.taxableAmount || 0,
      
      taxConfigurationSnapshot: taxConfigurationModel.getTaxConfiguration(targetTenantId),
      taxLines: latestRevision.taxLines || [],
      charges: latestRevision.charges || [],
      fiscalSections: latestRevision.fiscalSections || [],
      cgstPercent: latestRevision.cgstPercent,
      cgstAmount: latestRevision.cgstAmount,
      sgstPercent: latestRevision.sgstPercent,
      sgstAmount: latestRevision.sgstAmount,
      serviceChargePercent: latestRevision.serviceChargePercent,
      serviceChargeAmount: latestRevision.serviceChargeAmount,
      preRoundGrandTotal: latestRevision.preRoundGrandTotal ?? latestRevision.grandTotal,
      roundOffAmount: latestRevision.roundOffAmount || 0,
      grandTotal: latestRevision.grandTotal,

      items: latestRevision.items || [],

      // Particulars & GST Identifiers
      restaurantName: primaryTenant.name || 'Anchor Bistro & Cafe',
      gstin: primaryTenant.gstin || '29AAAAA0000A1Z5',
      fssaiLicense: primaryTenant.fssaiLicense || '11521001000123',
      cashierId: cashierId || 'emp-cashier',
      cashierName: cashierName || 'Cashier Desk',
      waiterId: latestRevision.waiterId,
      waiterName: latestRevision.waiterName,

      issuedAt: now,
      createdAt: now,
      status: 'ISSUED',
      correlationId: cid
    };

    if (dg?.authoritativeMode) {
      const response = await dg.rpc('rpc_issue_invoice', {
        p_tenant_id: targetTenantId,
        p_session_id: sessionId,
        p_series: invoiceRecord.invoiceSeries || 'POS',
        p_financial_year: invoiceRecord.financialYear || null,
        p_payload: invoiceRecord
      });
      const data = response.data || {};
      if (data.success !== true || !data.invoiceNumber) throw new Error(data.error || 'RPC_ISSUE_INVOICE_NOT_CONFIRMED');
      await dg.getCollection('invoices', targetTenantId);
      await dg.getCollection('bill_revisions', targetTenantId);
      const savedInvoice = this.getAllInvoicesForSession(sessionId, targetTenantId)
        .find(invoice => (invoice.invoiceNumber || invoice.invoice_number) === data.invoiceNumber);
      if (!savedInvoice) throw new Error('INVOICE_COMMITTED_BUT_NOT_READABLE');
      await billRevisionModel.markRevisionIssued(sessionId, data.invoiceNumber, targetTenantId);
      platformEventBus.publish('invoice:issued', {
        invoiceNumber: data.invoiceNumber, sessionId,
        tableNumber: savedInvoice.tableNumber, grandTotal: savedInvoice.grandTotal,
        cashierName, correlationId: cid, timestamp: now, serverPersisted: true
      });
      return savedInvoice;
    }

    await billRevisionModel.markRevisionIssued(sessionId, seqObj.invoiceNumber, targetTenantId);
    offlineStore.appendItem('invoices', invoiceRecord);
    this._syncInvoiceToCloud(dg, invoiceRecord, targetTenantId, cid, now);

    platformEventBus.publish('invoice:issued', {
      invoiceNumber: invoiceRecord.invoiceNumber,
      sessionId,
      tableNumber: invoiceRecord.tableNumber,
      grandTotal: invoiceRecord.grandTotal,
      cashierName,
      correlationId: cid,
      timestamp: now
    });

    return invoiceRecord;
  }

  /**
   * Explicit recovery path for a previously settled mixed bill with exactly
   * one fiscal invoice persisted. It refreshes authoritative cloud snapshots,
   * completes the missing class locally, then awaits the atomic database RPC.
   * The RPC also appends payment_invoice_links for every historical tender.
   *
   * Requires WRITES_MODE=server after the split-invoice migration is deployed.
   * Never edits/deletes the original invoice or payment rows.
   */
  async recoverMissingSplitInvoiceFromCloud({
    sessionId, tenantId = null, cashierId = 'emp-cashier', cashierName = 'Cashier'
  } = {}) {
    if (!sessionId) throw new Error('RECOVERY_SESSION_REQUIRED');
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    if (!dg?.authoritativeMode && !runtimeConfig.isServerWritesEnabled()) throw new Error('SERVER_WRITES_MODE_REQUIRED');
    if (!dg || dg.isOnline !== true || typeof dg.rpc !== 'function' || typeof dg.getCollection !== 'function') {
      throw new Error('RECOVERY_REQUIRES_ONLINE_DATA_GATEWAY');
    }

    // Refresh the immutable source revision, existing invoices, payments and
    // tax/tenant snapshots before building the missing document.
    await dg.getCollection('bill_revisions', targetTenantId);
    await dg.getCollection('invoices', targetTenantId);
    await dg.getCollection('payments', targetTenantId);
    await dg.getCollection('tax_configurations', targetTenantId);
    await dg.getCollection('tenants', targetTenantId);

    const revision = billRevisionModel.getLatestRevisionForSession(sessionId, targetTenantId);
    if (!revision || !this._hasMixedFiscalSections(revision)) {
      throw new Error('RECOVERY_REQUIRES_MIXED_FINALIZED_BILL_REVISION');
    }
    const existing = this.getAllInvoicesForSession(sessionId, targetTenantId)
      .filter(invoice => invoice.billClass === 'FOOD' || invoice.billClass === 'BAR');
    const existingClasses = new Set(existing.map(invoice => invoice.billClass));
    if (existing.length < 1 || existing.length > 2 || existingClasses.size !== existing.length) {
      throw new Error('RECOVERY_REQUIRES_ONE_VALID_FISCAL_INVOICE_OR_A_COMPLETE_PAIR');
    }
    if (existing.some(invoice =>
      (invoice.revisionId && invoice.revisionId !== revision.id)
      || (invoice.billNumber && revision.billNumber && invoice.billNumber !== revision.billNumber))) {
      throw new Error('RECOVERY_REVISION_MISMATCH');
    }

    const pair = await this.issueSplitInvoices({
      sessionId, cashierId, cashierName, tenantId: targetTenantId, _deferCloudSync: true
    });
    if (!pair.foodInvoice || !pair.barInvoice) throw new Error('RECOVERY_SPLIT_PAIR_BUILD_FAILED');
    if (dg.authoritativeMode) {
      return { success: true, sessionId, settlementId: pair.settlementId, invoiceNumbers: [pair.foodInvoice.invoiceNumber, pair.barInvoice.invoiceNumber], invoices: [pair.foodInvoice, pair.barInvoice], historicalPaymentsLinked: true };
    }

    const response = await dg.rpc('rpc_issue_split_invoices', {
      p_tenant_id: targetTenantId,
      p_session_id: sessionId,
      p_financial_year: pair.foodInvoice.financialYear || revision.financialYear || this.getCurrentFinancialYear(),
      p_food_payload: pair.foodInvoice,
      p_bar_payload: pair.barInvoice
    });
    const data = response && response.success && response.data
      ? (response.data[0] || response.data)
      : null;
    if (!data || !data.foodInvoice || !data.barInvoice) {
      throw new Error((response && response.error) || 'RECOVERY_SPLIT_RPC_FAILED');
    }

    const now = new Date().toISOString();
    this._reconcileIssuedInvoice(pair.foodInvoice, data.foodInvoice, targetTenantId, pair.settlementId, now);
    this._reconcileIssuedInvoice(pair.barInvoice, data.barInvoice, targetTenantId, pair.settlementId, now);
    billRevisionModel.markRevisionIssued(sessionId, data.foodInvoice.invoiceNumber, targetTenantId);
    return {
      success: true,
      sessionId,
      settlementId: pair.settlementId,
      invoiceNumbers: [data.foodInvoice.invoiceNumber, data.barInvoice.invoiceNumber],
      invoices: [pair.foodInvoice, pair.barInvoice],
      historicalPaymentsLinked: true
    };
  }

  /**
   * Persist a split pair through one database transaction when server writes
   * are enabled. The RPC is idempotent per session + fiscal class, so retrying
   * after a lost response safely returns the already-committed pair.
   */
  _syncSplitInvoicesToCloud(dg, additions, foodInvoice, barInvoice, tenantId, settlementId) {
    const useServer = runtimeConfig.isServerWritesEnabled()
      && dg && typeof dg.rpc === 'function'
      && dg.isOnline === true;
    if (useServer) {
      dg.rpc('rpc_issue_split_invoices', {
        p_tenant_id: tenantId,
        p_session_id: foodInvoice.sessionId,
        p_financial_year: foodInvoice.financialYear,
        p_food_payload: foodInvoice,
        p_bar_payload: barInvoice
      }).then(res => {
        const data = res && res.success && res.data ? (res.data[0] || res.data) : null;
        if (!data || !data.foodInvoice || !data.barInvoice) {
          throw new Error((res && res.error) || 'RPC_ISSUE_SPLIT_INVOICES_EMPTY');
        }
        this._reconcileIssuedInvoice(foodInvoice, data.foodInvoice, tenantId, settlementId, foodInvoice.issuedAt);
        this._reconcileIssuedInvoice(barInvoice, data.barInvoice, tenantId, settlementId, barInvoice.issuedAt);
        billRevisionModel.markRevisionIssued(foodInvoice.sessionId, data.foodInvoice.invoiceNumber, tenantId);
      }).catch(error => {
        // Do not fall back to two independent REST inserts: the server may have
        // committed before a transport failure. A later idempotent retry is safe.
        console.error('[invoiceModel] Atomic split invoice sync pending retry:', error.message);
      });
      return;
    }

    additions.forEach(invoice => {
      this._syncInvoiceToCloud(dg, invoice, tenantId, settlementId, invoice.issuedAt);
    });
  }

  /**
   * Stage 1C cloud persistence for a tax invoice.
   * - server writes ON + online + rpc available: call rpc_issue_invoice, which
   *   assigns the number atomically and inserts the row; reconcile the local
   *   record (id/invoiceNumber/sequence) from the response and re-notify.
   * - any failure / offline / flag OFF: fall back to the prior dg.create flow
   *   (invoices row + SYNCED journal), so behavior is byte-for-byte preserved.
   * Runs fire-and-forget so issueInvoice stays synchronous for UI callers.
   */
  _syncInvoiceToCloud(dg, invoiceRecord, targetTenantId, cid, now) {
    const useServer = runtimeConfig.isServerWritesEnabled()
      && dg
      && typeof dg.rpc === 'function'
      && typeof dg.isOnline !== 'undefined' && dg.isOnline;

    if (!useServer) {
      if (dg && typeof dg.create === 'function') {
        // Let DataGateway own the cloud write: create() never rejects and
        // queues a QUEUED job on failure/offline. Only append the SYNCED
        // audit journal row once the row is confirmed to have reached the
        // cloud (no QUEUED job left behind for this invoice).
        Promise.resolve(dg.create('invoices', invoiceRecord))
          .then(() => {
            if (this._hasPendingSyncedCandidate('invoices', cid, invoiceRecord)) {
              return;
            }
            const journalEntry = {
              job_id: 'job_' + invoiceRecord.id,
              job_type: 'TAX_INVOICE_ISSUED',
              tenant_id: targetTenantId,
              entity_name: 'invoices',
              payload: invoiceRecord,
              device_id: typeof navigator !== 'undefined' ? navigator.userAgent.substring(0, 30) : 'POS-TERMINAL-01',
              actor: invoiceRecord.cashierName,
              correlation_id: cid,
              sync_state: 'SYNCED',
              created_at: now
            };
            return dg.create('offline_journal', journalEntry);
          })
          .catch(e => console.warn('[invoiceModel] Cloud invoices sync error:', e.message));
      }
      return;
    }

    dg.rpc('rpc_issue_invoice', {
      p_tenant_id: targetTenantId,
      p_session_id: invoiceRecord.sessionId,
      p_series: invoiceRecord.invoiceSeries || 'POS',
      p_financial_year: invoiceRecord.financialYear || null,
      p_payload: invoiceRecord
    }).then(res => {
      const data = res && res.success && res.data ? (res.data[0] || res.data) : null;
      if (!data || !data.invoiceNumber) {
        throw new Error((res && res.error) || 'RPC_ISSUE_INVOICE_EMPTY');
      }
      this._reconcileIssuedInvoice(invoiceRecord, data, targetTenantId, cid, now);
    }).catch(err => {
      console.warn('[invoiceModel] rpc_issue_invoice failed, falling back to REST create:', err.message);
      if (dg && typeof dg.create === 'function') {
        dg.create('invoices', invoiceRecord).catch(e => console.warn('[invoiceModel] Cloud invoices sync error:', e.message));
      }
    });
  }

  /**
   * Detect whether DataGateway left an unsynced (QUEUED/PENDING/ERROR) job for
   * this entity+correlation, meaning the cloud write is not yet confirmed and
   * the manual SYNCED audit row must be suppressed. Tolerates both the
   * camelCase (offlineJournal) and snake_case (manual) journal shapes.
   */
  _hasPendingSyncedCandidate(entityName, cid, record) {
    const list = offlineStore.getCollection('offline_journal') || [];
    return list.some(j => {
      const entity = j.entityName || j.entity_name;
      if (entity !== entityName) return false;
      const state = j.syncState || j.sync_state || 'QUEUED';
      if (state !== 'QUEUED' && state !== 'PENDING' && state !== 'ERROR') return false;
      const p = j.payload || {};
      const jobCid = p.correlationId || j.correlationId || j.correlation_id;
      return (cid && jobCid === cid) || (record && p.id === record.id);
    });
  }

  /**
   * Replace the optimistic local number with the DB-assigned authoritative one
   * and re-broadcast so any later refresh shows the true GST invoice number. Old
   * (preview) row is removed to keep the local store consistent with the cloud.
   */
  _reconcileIssuedInvoice(invoiceRecord, data, targetTenantId, cid, now) {
    const list = (offlineStore.getCollection('invoices') || []).filter(i => {
      const sameTenant = (i.tenantId || i.tenant_id) === targetTenantId;
      const sameLocalRecord = i.id === invoiceRecord.id;
      const sameIssuedNumber = sameTenant && (i.invoiceNumber || i.invoice_number) === data.invoiceNumber;
      return !sameLocalRecord && !sameIssuedNumber;
    });
    const finalRecord = {
      ...invoiceRecord,
      id: data.id || invoiceRecord.id,
      invoiceNumber: data.invoiceNumber,
      invoice_number: data.invoiceNumber,
      invoiceSequence: data.invoiceSequence != null ? data.invoiceSequence : invoiceRecord.invoiceSequence,
      financialYear: data.financialYear || invoiceRecord.financialYear,
      correlationId: cid
    };
    list.push(finalRecord);
    offlineStore.setCollection('invoices', list);

    const dg = this._getDataGateway();
    if (dg && typeof dg.create === 'function') {
      const journalEntry = {
        job_id: 'job_' + finalRecord.id,
        job_type: 'TAX_INVOICE_ISSUED',
        tenant_id: targetTenantId,
        entity_name: 'invoices',
        payload: finalRecord,
        device_id: typeof navigator !== 'undefined' ? navigator.userAgent.substring(0, 30) : 'POS-TERMINAL-01',
        actor: finalRecord.cashierName,
        correlation_id: cid,
        sync_state: 'SYNCED',
        created_at: now
      };
      dg.create('offline_journal', journalEntry).catch(() => {});
    }
    platformEventBus.publish('invoice:reconciled', {
      sessionId: finalRecord.sessionId,
      invoiceNumber: finalRecord.invoiceNumber,
      previousNumber: invoiceRecord.invoiceNumber
    });
  }
}

export const invoiceModel = new InvoiceModel();
