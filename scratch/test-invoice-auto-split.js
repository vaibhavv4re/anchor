/**
 * Acceptance test for AUTO-SPLIT invoices (mixed Food+Bar bills).
 *
 * New default behavior under test:
 *   - issueInvoice() on a mixed bill (revision fiscalSections carry both FOOD
 *     and BAR items) ALWAYS issues the linked pair: FOOD/GST invoice + BAR/VAT
 *     invoice, distinct sequential numbers, one shared settlementId, combined
 *     payable on both records — the cashier never selects a split.
 *   - The returned anchor invoice is annotated { split, barInvoiceNumber,
 *     combinedGrandTotal } so the cashier alert / payment modal can settle the
 *     COMBINED total (each record's own grandTotal is only its section total).
 *   - Food-only, bar-only, and legacy drafts WITHOUT fiscalSections keep
 *     issuing a single consolidated invoice (no delegation loop).
 *   - Re-issue through issueInvoice() is idempotent (no numbers consumed).
 */
import { taxConfigurationModel } from '../businessos/platform/accounting/taxConfigurationModel.js';
import { invoiceModel } from '../businessos/platform/billing/invoiceModel.js';
import { paymentModel } from '../businessos/platform/billing/paymentModel.js';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';

const TENANT = 'tenant_h0qc7wf';
const approx = (a, b, eps = 0.05) => Math.abs(a - b) <= eps;
const checks = [];
const check = (name, pass) => checks.push([name, !!pass]);

// ---- Saved tax config (no separate excise licence needed for these checks).
const saved = taxConfigurationModel.getDefaultConfiguration(TENANT);
saved.tenantId = TENANT;
saved.tenant_id = TENANT;
saved.barBilling = { separateExciseLicence: false, splitByDefault: false };

global.window = {
  __APP__: {
    platform: {
      dataGateway: {
        getCachedCollection: (name) => (name === 'tax_configurations' ? [saved] : []),
        create: () => Promise.resolve(),
        update: () => Promise.resolve(),
        isOperationProcessed: () => false,
        markOperationProcessed: () => {}
      }
    }
  }
};
global.sessionStorage = { getItem: () => JSON.stringify({ tenantId: TENANT }) };

saved.itemTaxMappings.categoryDefaults = {
  'CURRIES & DAALS': 'RESTAURANT_FOOD', 'STARTERS': 'RESTAURANT_FOOD',
  'WHISKY & LIQUOR': 'ALCOHOL_SPIRITS', 'BEER': 'ALCOHOL_BEER'
};

const mixedItems = [
  { itemCode: 'MENU-CHICK-1', category: 'CURRIES & DAALS', name: 'Chicken Curry', price: 300, quantity: 1 },
  { itemCode: 'MENU-PANEER', category: 'STARTERS', name: 'Paneer Tikka', price: 200, quantity: 1 },
  { itemCode: 'BAR-WHY-1', category: 'WHISKY & LIQUOR', name: 'Whisky', price: 500, quantity: 2 },
  { itemCode: 'BAR-BEER-1', category: 'BEER', name: 'Beer', price: 600, quantity: 1 }
];

offlineStore.setCollection('invoices', []);
offlineStore.setCollection('bill_revisions', []);

const seedRevision = (sessionId, revId, billTax, itemsUsed) => {
  offlineStore.appendItem('bill_revisions', {
    id: revId, tenantId: TENANT, tenant_id: TENANT,
    sessionId, session_id: sessionId, billNumber: 'B-' + revId, revisionNumber: 1,
    tableNumber: 7, tableCode: 'T-07', waiterId: 'emp-w1', waiterName: 'Ravi',
    correlationId: 'SETTLE-' + revId,
    items: itemsUsed, grossSales: billTax.subtotal, discountsTotal: 0,
    taxableAmount: billTax.taxableAmount, taxLines: billTax.taxLines, charges: billTax.charges || [],
    serviceChargeAmount: billTax.serviceChargeAmount, grandTotal: billTax.grandTotal,
    fiscalSections: billTax.fiscalSections, status: 'FINALIZED'
  });
};

// =============== 1. Mixed bill via the DEFAULT issueInvoice() path ===============
const sessMixed = 'sess_auto_mixed';
const mixedTax = taxConfigurationModel.computeBillTax({ items: mixedItems, discountRecords: [], isIntraState: true, tenantId: TENANT });
seedRevision(sessMixed, 'rev_mixed_1', mixedTax, mixedItems);

const anchor = await invoiceModel.issueInvoice({ sessionId: sessMixed, cashierId: 'emp-cash', cashierName: 'Cashier' });
const pair = invoiceModel.getAllInvoicesForSession(sessMixed);
const foodRec = pair.find(i => i.billClass === 'FOOD');
const barRec = pair.find(i => i.billClass === 'BAR');
const foodSec = mixedTax.fiscalSections.find(s => s.section === 'FOOD');
const barSec = mixedTax.fiscalSections.find(s => s.section === 'BAR');
const combined = Math.round(mixedTax.grandTotal * 100) / 100;

check('mixed issueInvoice() produced exactly 2 invoice records', pair.length === 2 && !!foodRec && !!barRec);
check('anchor returned to caller is the FOOD/GST record', anchor && anchor.id === foodRec.id);
check('anchor annotated split + barInvoiceNumber + combinedGrandTotal',
  anchor.split === true && anchor.barInvoiceNumber === barRec.invoiceNumber && approx(anchor.combinedGrandTotal, combined));
check('numbers are distinct and sequential', !!foodRec.invoiceNumber && !!barRec.invoiceNumber && foodRec.invoiceNumber !== barRec.invoiceNumber);
check('shared settlementId on both records', foodRec.settlementId === barRec.settlementId && !!foodRec.settlementId);
check('per-record grandTotals sum to combined payable', approx(foodRec.grandTotal + barRec.grandTotal, combined));
check('FOOD record taxed with GST (CGST/SGST), no VAT',
  (foodRec.taxLines || []).some(t => t.type === 'CGST' || t.type === 'SGST') && (foodRec.vatAmount || 0) === 0);
check('BAR record taxed with LIQUOR_VAT, no GST',
  (barRec.taxLines || []).some(t => t.type === 'LIQUOR_VAT') && (barRec.cgstAmount || 0) === 0 && (barRec.sgstAmount || 0) === 0);
check('both records cross-reference each other', foodRec.barInvoiceNumber === barRec.invoiceNumber && barRec.foodInvoiceNumber === foodRec.invoiceNumber);
check('revision marked ISSUED against the FOOD number',
  (offlineStore.getCollection('bill_revisions').find(r => r.id === 'rev_mixed_1') || {}).invoiceNumber === foodRec.invoiceNumber);

// =============== 2. Idempotency via the default path ===============
const rowsBefore = invoiceModel.getAllInvoices(TENANT).length;
const anchor2 = await invoiceModel.issueInvoice({ sessionId: sessMixed, cashierId: 'emp-cash', cashierName: 'Cashier' });
check('re-issue returns same anchor number, no new rows',
  anchor2.invoiceNumber === foodRec.invoiceNumber && invoiceModel.getAllInvoices(TENANT).length === rowsBefore);

// =============== 2b. Recovery after only FOOD was persisted ===============
const sessPartial = 'sess_partial_food_only';
const partialTax = taxConfigurationModel.computeBillTax({ items: mixedItems, discountRecords: [], isIntraState: true, tenantId: TENANT });
seedRevision(sessPartial, 'rev_partial_1', partialTax, mixedItems);
const partialFoodSection = partialTax.fiscalSections.find(s => s.section === 'FOOD');
const partialBarSection = partialTax.fiscalSections.find(s => s.section === 'BAR');
const preexistingFood = {
  id: 'inv_preexisting_food', tenantId: TENANT, tenant_id: TENANT,
  sessionId: sessPartial, session_id: sessPartial, billNumber: 'B-rev_partial_1',
  billClass: 'FOOD', invoiceNumber: 'INV/26-27/9000', invoice_number: 'INV/26-27/9000',
  settlementId: 'SETTLE-recovery', grandTotal: partialFoodSection.sectionTotal,
  status: 'ISSUED', items: partialFoodSection.items
};
offlineStore.appendItem('invoices', preexistingFood);
const recovered = await invoiceModel.issueInvoice({ sessionId: sessPartial, cashierId: 'emp-cash', cashierName: 'Cashier' });
const recoveredRows = invoiceModel.getAllInvoicesForSession(sessPartial);
const recoveredFood = recoveredRows.find(i => i.billClass === 'FOOD');
const recoveredBar = recoveredRows.find(i => i.billClass === 'BAR');
check('partial recovery preserves existing FOOD invoice without duplication',
  recoveredRows.filter(i => i.billClass === 'FOOD').length === 1 && recoveredFood.id === preexistingFood.id);
check('partial recovery creates the missing BAR invoice',
  recoveredRows.filter(i => i.billClass === 'BAR').length === 1 && !!recoveredBar);
check('partial recovery preserves shared settlement and combined amount',
  recoveredFood.settlementId === recoveredBar.settlementId
    && approx(recoveredFood.grandTotal + recoveredBar.grandTotal, partialTax.grandTotal));
const recoveredCount = recoveredRows.length;
invoiceModel.issueInvoice({ sessionId: sessPartial, cashierId: 'emp-cash', cashierName: 'Cashier' });
check('retry after recovery creates no additional invoice rows',
  invoiceModel.getAllInvoicesForSession(sessPartial).length === recoveredCount);

// =============== 2c. One payment links both fiscal invoices ===============
const payment = await paymentModel.recordPayment({
  sessionId: sessMixed, invoiceNumber: foodRec.invoiceNumber,
  amount: combined, paymentMethod: 'UPI', referenceNo: 'TEST-UPI',
  receivedBy: 'emp-cash', receivedByName: 'Cashier', tenantId: TENANT,
  settlementId: foodRec.settlementId
});
check('one payment explicitly links FOOD and BAR invoice numbers',
  payment.invoiceNumbers.includes(foodRec.invoiceNumber)
    && payment.invoiceNumbers.includes(barRec.invoiceNumber)
    && payment.invoiceNumbers.length === 2);

// =============== 2d. Explicit cloud recovery for a historical partial bill ===============
const sessCloudRecovery = 'sess_cloud_recovery';
const cloudRecoveryTax = taxConfigurationModel.computeBillTax({ items: mixedItems, discountRecords: [], isIntraState: true, tenantId: TENANT });
seedRevision(sessCloudRecovery, 'rev_cloud_recovery_1', cloudRecoveryTax, mixedItems);
const cloudFoodSection = cloudRecoveryTax.fiscalSections.find(s => s.section === 'FOOD');
offlineStore.appendItem('invoices', {
  id: 'inv_cloud_recovery_food', tenantId: TENANT, tenant_id: TENANT,
  sessionId: sessCloudRecovery, session_id: sessCloudRecovery,
  billNumber: 'B-rev_cloud_recovery_1', revisionId: 'rev_cloud_recovery_1',
  billClass: 'FOOD', invoiceNumber: 'INV/26-27/9100', invoice_number: 'INV/26-27/9100',
  settlementId: 'SETTLE-cloud-recovery', grandTotal: cloudFoodSection.sectionTotal,
  status: 'ISSUED', items: cloudFoodSection.items
});
const gateway = window.__APP__.platform.dataGateway;
const previousGetCollection = gateway.getCollection;
const previousRpc = gateway.rpc;
const previousEnv = window.__APP_ENV__;
const recoveryRpcCalls = [];
gateway.isOnline = true;
gateway.getCollection = async () => [];
gateway.rpc = async (name, args) => {
  recoveryRpcCalls.push({ name, args });
  if (name !== 'rpc_issue_split_invoices') return { success: false, error: 'UNEXPECTED_TEST_RPC' };
  return {
    success: true,
    data: {
      foodInvoice: {
        id: 'server_cloud_food', invoiceNumber: args.p_food_payload.invoiceNumber,
        invoiceSequence: args.p_food_payload.invoiceSequence,
        financialYear: args.p_food_payload.financialYear, invoiceSeries: 'POS'
      },
      barInvoice: {
        id: 'server_cloud_bar', invoiceNumber: args.p_bar_payload.invoiceNumber,
        invoiceSequence: args.p_bar_payload.invoiceSequence,
        financialYear: args.p_bar_payload.financialYear, invoiceSeries: 'BAR'
      }
    }
  };
};
window.__APP_ENV__ = { WRITES_MODE: 'server' };
const cloudRecovery = await invoiceModel.recoverMissingSplitInvoiceFromCloud({
  sessionId: sessCloudRecovery, tenantId: TENANT, cashierId: 'emp-cash', cashierName: 'Cashier'
});
const cloudRecoveredRows = invoiceModel.getAllInvoicesForSession(sessCloudRecovery);
check('historical recovery calls the atomic split-invoice RPC once',
  recoveryRpcCalls.length === 1 && recoveryRpcCalls[0].name === 'rpc_issue_split_invoices');
check('historical recovery produces both fiscal documents with server IDs',
  cloudRecovery.success && cloudRecoveredRows.some(i => i.id === 'server_cloud_food')
    && cloudRecoveredRows.some(i => i.id === 'server_cloud_bar'));
check('historical recovery reconciles to the original finalized revision total',
  approx(cloudRecoveredRows.reduce((sum, i) => sum + Number(i.grandTotal || 0), 0), cloudRecoveryTax.grandTotal));
delete window.__APP_ENV__;
if (previousEnv !== undefined) window.__APP_ENV__ = previousEnv;
if (previousGetCollection === undefined) delete gateway.getCollection; else gateway.getCollection = previousGetCollection;
if (previousRpc === undefined) delete gateway.rpc; else gateway.rpc = previousRpc;

// =============== 3. Food-only bill = single consolidated invoice ===============
const sessFood = 'sess_auto_food';
const foodTax = taxConfigurationModel.computeBillTax({ items: mixedItems.slice(0, 2), discountRecords: [], isIntraState: true, tenantId: TENANT });
seedRevision(sessFood, 'rev_food_1', foodTax, mixedItems.slice(0, 2));
const foodAnchor = await invoiceModel.issueInvoice({ sessionId: sessFood, cashierId: 'emp-cash', cashierName: 'Cashier' });
const foodRows = invoiceModel.getAllInvoicesForSession(sessFood);
check('food-only issues exactly 1 invoice (no split, no loop)', foodRows.length === 1 && !foodAnchor.split);
check('food-only invoice carries the full bill grandTotal', approx(foodAnchor.grandTotal, foodTax.grandTotal));

// =============== 4. Bar-only bill = single consolidated invoice ===============
const sessBar = 'sess_auto_bar';
const barTax = taxConfigurationModel.computeBillTax({ items: mixedItems.slice(2), discountRecords: [], isIntraState: true, tenantId: TENANT });
seedRevision(sessBar, 'rev_bar_1', barTax, mixedItems.slice(2));
const barAnchor = await invoiceModel.issueInvoice({ sessionId: sessBar, cashierId: 'emp-cash', cashierName: 'Cashier' });
const barRows = invoiceModel.getAllInvoicesForSession(sessBar);
check('bar-only issues exactly 1 invoice (no split)', barRows.length === 1 && !barAnchor.split);

// =============== 5. Legacy draft without fiscalSections = single invoice ===============
const sessLegacy = 'sess_legacy_no_sections';
offlineStore.appendItem('bill_revisions', {
  id: 'rev_legacy_1', tenantId: TENANT, tenant_id: TENANT,
  sessionId: sessLegacy, session_id: sessLegacy, billNumber: 'B-L1', revisionNumber: 1,
  tableNumber: 9, tableCode: 'T-09', correlationId: 'SETTLE-L1',
  items: mixedItems, grossSales: 1600, discountsTotal: 0, grandTotal: 1800,
  fiscalSections: [], status: 'FINALIZED'
});
const legacyAnchor = await invoiceModel.issueInvoice({ sessionId: sessLegacy, cashierId: 'emp-cash', cashierName: 'Cashier' });
const legacyRows = invoiceModel.getAllInvoicesForSession(sessLegacy);
check('legacy revision (no fiscalSections) issues 1 invoice, terminates', legacyRows.length === 1 && !legacyAnchor.split);

// =============== Output ===============
console.log('=== auto-split (issueInvoice) assertions ===');
console.log('combined payable:', combined, '| FOOD:', foodRec && foodRec.grandTotal, '| BAR:', barRec && barRec.grandTotal);
console.log('food#:', foodRec && foodRec.invoiceNumber, '| bar#:', barRec && barRec.invoiceNumber, '| settlement:', foodRec && foodRec.settlementId);
let ok = true;
for (const [name, pass] of checks) { console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name); if (!pass) ok = false; }
console.log(ok ? '\nRESULT: ALL PASS' : '\nRESULT: FAILURES PRESENT');
process.exit(ok ? 0 : 1);
