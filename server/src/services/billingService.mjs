/**
 * Anchor LAN — Server-Authoritative Billing, Split Fiscal Invoices & Immutable Payments
 * Directly reuses taxConfigurationModel.computeBillTax() and invoiceModel.calculateSplitInvoiceTotals().
 */
import { randomUUID, createHash } from "node:crypto";
import { taxConfigurationModel } from "../../../businessos/platform/accounting/taxConfigurationModel.js";
import { calculateSplitInvoiceTotals, allocateSectionDiscountRecords } from "../../../businessos/platform/billing/invoiceModel.js";
import { calculateCeilingRoundOff } from "../../../businessos/platform/billing/billReportingUtils.js";
import { resolveBillDiscountRecords } from "../../../businessos/platform/offers/offerEngine.js";
import { getIstFinancialYear } from "../utils/istDate.mjs";

const roundMoney = v => Math.round((Number(v) || 0) * 100) / 100;

export { calculateCeilingRoundOff };

export function getCurrentFinancialYear(date = new Date()) {
  return getIstFinancialYear(date);
}

/**
 * Deterministically allocates settled payments across split invoices (e.g. FOOD + BAR)
 * in integer paise without ever exceeding each invoice's balance.
 * Any ceiling round-off surplus is recorded explicitly as an allocation with
 * allocationType='ROUND_OFF' (invoiceId=null, billClass='COMBINED').
 */
export function allocatePaymentsToInvoices(payments = [], invoices = [], roundOffAmount = 0) {
  const allocations = [];
  if (!payments.length || !invoices.length) return allocations;

  const invState = invoices.map((inv) => ({
    id: inv.id,
    billClass: inv.billClass || inv.bill_class || "FOOD",
    remainingPaise: Math.max(0, Math.round((Number(inv.grandTotal ?? inv.grand_total) || 0) * 100))
  }));
  let roundOffRemainingPaise = Math.max(0, Math.round((Number(roundOffAmount) || 0) * 100));

  for (const pay of payments) {
    let payRemaining = Math.max(0, Math.round((Number(pay.amount) || 0) * 100));
    if (payRemaining <= 0) continue;

    for (const inv of invState) {
      if (payRemaining <= 0) break;
      if (inv.remainingPaise <= 0) continue;

      const allocPaise = Math.min(payRemaining, inv.remainingPaise);
      if (allocPaise <= 0) continue;

      allocations.push({
        id: `alloc-${randomUUID()}`,
        paymentId: pay.id,
        invoiceId: inv.id,
        billClass: inv.billClass,
        allocationType: "INVOICE",
        allocatedAmount: roundMoney(allocPaise / 100)
      });
      payRemaining -= allocPaise;
      inv.remainingPaise -= allocPaise;
    }

    if (payRemaining > 0 && roundOffRemainingPaise > 0) {
      const roAllocPaise = Math.min(payRemaining, roundOffRemainingPaise);
      if (roAllocPaise > 0) {
        allocations.push({
          id: `alloc-${randomUUID()}`,
          paymentId: pay.id,
          invoiceId: null,
          billClass: "COMBINED",
          allocationType: "ROUND_OFF",
          allocatedAmount: roundMoney(roAllocPaise / 100)
        });
        payRemaining -= roAllocPaise;
        roundOffRemainingPaise -= roAllocPaise;
      }
    }
  }
  return allocations;
}

async function loadTenantTaxConfig(client, tenantId) {
  const defaults = taxConfigurationModel.getDefaultConfiguration(tenantId);
  const res = await client.query("SELECT data FROM anchor_local_tax_configurations WHERE tenant_id=$1", [tenantId]);
  if (res.rowCount && res.rows[0].data && Object.keys(res.rows[0].data).length > 0) {
    const raw = res.rows[0].data;
    const found = raw?.data?.data || raw?.data || raw;
    const storedMappings = (found.itemTaxMappings && typeof found.itemTaxMappings === "object") ? found.itemTaxMappings : {};
    return {
      ...defaults,
      ...found,
      gstRegistration: { ...defaults.gstRegistration, ...(found.gstRegistration || {}) },
      serviceCharge: { ...defaults.serviceCharge, ...(found.serviceCharge || {}) },
      barBilling: { ...defaults.barBilling, ...(found.barBilling || {}) },
      taxCategories: (Array.isArray(found.taxCategories) && found.taxCategories.length) ? found.taxCategories : defaults.taxCategories,
      taxRules: (Array.isArray(found.taxRules) && found.taxRules.length) ? found.taxRules : defaults.taxRules,
      itemTaxMappings: {
        categoryDefaults: { ...defaults.itemTaxMappings.categoryDefaults, ...(storedMappings.categoryDefaults || {}) },
        itemOverrides: { ...(storedMappings.itemOverrides || {}) },
        __default: storedMappings.__default || defaults.itemTaxMappings.__default
      }
    };
  }
  return defaults;
}

async function loadSessionBillableItems(client, tenantId, sessionId) {
  const ordersRes = await client.query(
    `SELECT id, payload FROM anchor_local_orders
     WHERE tenant_id=$1 AND session_id=$2 AND order_status <> 'CANCELLED'
     ORDER BY created_at`,
    [tenantId, sessionId]
  );
  const rawItems = [];
  for (const row of ordersRes.rows) {
    const items = Array.isArray(row.payload?.items) ? row.payload.items : [];
    for (const it of items) {
      if (it.status === "CANCELLED" || it.cancelled) continue;
      rawItems.push(it);
    }
  }
  if (!rawItems.length) return [];

  const codes = [...new Set(rawItems.map(it => String(it.itemCode || "")).filter(Boolean))];
  const menuRes = await client.query(
    `SELECT item_code, category, tax_profile, routing
     FROM anchor_local_menu_items WHERE tenant_id=$1 AND item_code = ANY($2::text[])`,
    [tenantId, codes]
  );
  const menuByCode = new Map(menuRes.rows.map(m => [m.item_code, m]));

  return rawItems.map(it => {
    const m = menuByCode.get(String(it.itemCode || ""));
    const rawQuantity = it.quantity;
    const qty = rawQuantity === undefined || rawQuantity === null || rawQuantity === "" ? 1 : Number(rawQuantity);
    const rawPrice = it.unitPrice ?? it.price;
    const price = Number(rawPrice);
    const lineRef = it.lineItemId || it.lineId || it.id || it.itemCode || "UNKNOWN";
    if (rawQuantity === undefined || rawQuantity === null || rawQuantity === "" || !Number.isFinite(qty) || qty <= 0) {
      const error = new Error(`BILL_LINE_QUANTITY_INVALID:${lineRef}`);
      error.status = 422;
      error.code = "BILL_LINE_QUANTITY_INVALID";
      throw error;
    }
    if (rawPrice === undefined || rawPrice === null || rawPrice === "" || !Number.isFinite(price) || price < 0) {
      const error = new Error(`BILL_LINE_PRICE_INVALID:${lineRef}`);
      error.status = 422;
      error.code = "BILL_LINE_PRICE_INVALID";
      throw error;
    }
    if (price === 0 && it.isComplimentary !== true && it.isZeroPriced !== true && !String(it.zeroPriceReason || "").trim()) {
      const error = new Error(`BILL_LINE_ZERO_PRICE_UNCONFIRMED:${lineRef}`);
      error.status = 422;
      error.code = "BILL_LINE_ZERO_PRICE_UNCONFIRMED";
      throw error;
    }
    // Carry order-time offer pins through to the bill so discounts are derived
    // from the pinned snapshot, never from a live offer re-evaluation.
    const rawSnaps = it.offerSnapshots || it.offer_snapshots
      || (it.offerSnapshot ? [it.offerSnapshot] : null)
      || (it.offer_snapshot ? [it.offer_snapshot] : null)
      || [];
    const offerSnapshots = (Array.isArray(rawSnaps) ? rawSnaps : [rawSnaps])
      .filter((s) => s && typeof s === "object");
    const offerLabel = it.offerLabel || it.offer_label
      || offerSnapshots.map((s) => s.label || s.offerName).filter(Boolean).join(" + ")
      || null;
    return {
      lineItemId: it.lineItemId || it.lineId || it.id || null,
      itemId: it.itemId || null,
      itemCode: it.itemCode,
      name: it.itemName || it.name || it.itemCode,
      quantity: qty,
      price,
      lineTotal: roundMoney(qty * price),
      category: it.category || m?.category || "GENERAL",
      taxCategoryCode: it.taxCategoryCode || null,
      fiscalClassification: it.fiscalClassification || null,
      isLiquor: it.isLiquor,
      taxProfile: it.taxProfile || m?.tax_profile || "GST_5",
      pricingMode: it.pricingMode || it.pricing_mode || null,
      routing: it.routing || m?.routing || "KITCHEN_LINE",
      ...(offerSnapshots.length ? { offerSnapshots, offerSnapshot: offerSnapshots[0] } : {}),
      ...(offerSnapshots.length && offerLabel ? { offerLabel } : {})
    };
  });
}

export async function computeSessionBillPreview(client, { tenantId, sessionId, discountRecords = [], includeServiceCharge = true }) {
  const [items, config] = await Promise.all([
    loadSessionBillableItems(client, tenantId, sessionId),
    loadTenantTaxConfig(client, tenantId)
  ]);
  // Snapshot-derived offer records are the source of truth; merge any explicit
  // records on top (deduped/clamped by the engine).
  const resolvedDiscountRecords = resolveBillDiscountRecords(items, discountRecords || []);
  const rawTaxResult = taxConfigurationModel.computeBillTax({
    items,
    discountRecords: resolvedDiscountRecords,
    config,
    isIntraState: true,
    tenantId,
    includeServiceCharge
  });
  const rounding = calculateCeilingRoundOff(rawTaxResult.grandTotal);
  const taxResult = {
    ...rawTaxResult,
    billTotalBeforeRounding: rounding.billTotalBeforeRounding,
    roundOffAmount: rounding.roundOffAmount,
    grandTotalPayable: rounding.grandTotalPayable
  };
  return { items, discountRecords: resolvedDiscountRecords, taxResult };
}

async function allocateInvoiceNumber(client, tenantId, financialYear, prefix = "INV") {
  const res = await client.query(
    `INSERT INTO anchor_local_invoice_sequences (tenant_id, financial_year, prefix, last_seq)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (tenant_id, financial_year, prefix)
     DO UPDATE SET last_seq = anchor_local_invoice_sequences.last_seq + 1, updated_at = NOW()
     RETURNING last_seq`,
    [tenantId, financialYear, prefix]
  );
  const seq = String(res.rows[0].last_seq).padStart(5, "0");
  return `${prefix}/${financialYear}/${seq}`;
}

export async function generateBillRevision(client, { tenantId, actorId, sessionId, discountRecords = [], includeServiceCharge = true }) {
  const sessRes = await client.query(
    "SELECT id, table_code, status, bill_status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
    [sessionId, tenantId]
  );
  if (!sessRes.rowCount) {
    const e = new Error("SESSION_NOT_FOUND"); e.status = 404; throw e;
  }
  const sessRow = sessRes.rows[0];
  if (["PAYMENT_RECEIVED", "CLOSED"].includes(String(sessRow.status || "").toUpperCase()) || String(sessRow.bill_status || "").toUpperCase() === "PAID") {
    const e = new Error("SESSION_ALREADY_PAID"); e.status = 409; throw e;
  }
  const { items, discountRecords: resolvedDiscountRecords, taxResult } = await computeSessionBillPreview(client, { tenantId, sessionId, discountRecords, includeServiceCharge });
  if (!items.length) {
    const e = new Error("NO_BILLABLE_ITEMS"); e.status = 400; throw e;
  }

  const prevRes = await client.query(
    "SELECT bill_number, COALESCE(MAX(revision_number), 0)::int AS max_rev FROM anchor_local_bill_revisions WHERE tenant_id=$1 AND session_id=$2 GROUP BY bill_number ORDER BY max_rev DESC LIMIT 1",
    [tenantId, sessionId]
  );
  const billNumber = prevRes.rowCount ? prevRes.rows[0].bill_number : `BILL-${Date.now().toString(36).toUpperCase()}`;
  const revisionNumber = prevRes.rowCount ? prevRes.rows[0].max_rev + 1 : 1;
  const revId = `rev-${randomUUID()}`;
  const nowIso = new Date().toISOString();
  const payload = {
    id: revId, tenantId, sessionId, tableCode: sessRes.rows[0].table_code,
    billNumber, revisionNumber,
    revisionStatus: "GENERATED", invoiceStatus: "NOT_ISSUED", paymentStatus: "UNPAID",
    serviceChargeApplied: Boolean(includeServiceCharge),
    billingSource: "CASHIER",
    createdAt: nowIso,
    items, discountRecords: resolvedDiscountRecords, ...taxResult
  };

  await client.query(
    `INSERT INTO anchor_local_bill_revisions
     (id, tenant_id, session_id, bill_number, revision_number, subtotal, discounts_total, service_charge_amount, tax_total, grand_total, bill_total_before_rounding, round_off_amount, grand_total_payable, revision_status, invoice_status, payment_status, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'GENERATED','NOT_ISSUED','UNPAID',$14::jsonb)`,
    [revId, tenantId, sessionId, billNumber, revisionNumber, taxResult.grossSales, taxResult.discountsTotal, taxResult.serviceChargeAmount, taxResult.totalTax, taxResult.grandTotal, taxResult.billTotalBeforeRounding, taxResult.roundOffAmount, taxResult.grandTotalPayable, JSON.stringify(payload)]
  );
  await client.query("UPDATE anchor_local_table_sessions SET bill_status='BILLED', updated_at=NOW() WHERE id=$1", [sessionId]);
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,'BILL_GENERATED','bill_revision',$3,$4::jsonb)",
    [tenantId, actorId, revId, JSON.stringify({ billNumber, revisionNumber, grandTotal: taxResult.grandTotal })]
  );
  return payload;
}

/**
 * Fail-closed reconciliation for the immutable bill snapshot. Every fiscal
 * section must account for the exact source lines and the bill-level totals
 * must reconcile before any invoice or settlement is written.
 */
/**
 * Resolve settlement totals from an immutable bill revision, including older
 * snapshots that predate the explicit payable/round-off fields.
 */
export function resolveBillRevisionSettlementTotals(rev) {
  const savedBillTotal = rev?.billTotalBeforeRounding ?? rev?.bill_total_before_rounding;
  const savedGrandTotal = rev?.grandTotal ?? rev?.grand_total;
  const savedPayable = rev?.grandTotalPayable ?? rev?.grand_total_payable;
  const hasValue = value => value !== undefined && value !== null && value !== "";
  const rawBillTotal = hasValue(savedBillTotal) ? Number(savedBillTotal) : NaN;
  const rawGrandTotal = hasValue(savedGrandTotal) ? Number(savedGrandTotal) : NaN;
  const rawSavedPayable = hasValue(savedPayable) ? Number(savedPayable) : NaN;

  // Some older/local revisions contain a defaulted zero in
  // bill_total_before_rounding while grand_total still has the real bill.
  // Prefer the non-zero saved bill total; never let that placeholder zero
  // erase a valid grand_total.
  const rawBaseTotal = Number.isFinite(rawBillTotal) && rawBillTotal > 0
    ? rawBillTotal
    : (Number.isFinite(rawGrandTotal) && rawGrandTotal > 0
      ? rawGrandTotal
      : (Number.isFinite(rawBillTotal) ? rawBillTotal : rawGrandTotal));
  const hasBaseTotal = Number.isFinite(rawBaseTotal) && rawBaseTotal >= 0;

  // Cashier settlement is to the nearest whole rupee. A missing or
  // defaulted-zero payable is derived from the saved bill amount, not zero.
  const useSavedPayable = Number.isFinite(rawSavedPayable)
    && rawSavedPayable >= 0
    && (rawSavedPayable > 0 || rawBaseTotal === 0);
  const billTotalBeforeRounding = roundMoney(rawBaseTotal);
  // Match the cashier's calculateCeilingRoundOff() exactly: round the
  // bill to paise first, then ceil to the next whole rupee (not Math.round).
  const billTotalPaise = Math.max(0, Math.round(billTotalBeforeRounding * 100));
  const grandTotalPayable = useSavedPayable
    ? roundMoney(rawSavedPayable)
    : (Math.ceil(billTotalPaise / 100) * 100) / 100;
  const roundOffAmount = roundMoney(grandTotalPayable - billTotalBeforeRounding);

  if (!hasBaseTotal
    || (hasValue(savedBillTotal) && !Number.isFinite(rawBillTotal))
    || (hasValue(savedGrandTotal) && !Number.isFinite(rawGrandTotal))
    || (hasValue(savedPayable) && !Number.isFinite(rawSavedPayable))
    || grandTotalPayable < 0
    || !Number.isFinite(roundOffAmount)) {
    const e = new Error("BILL_REVISION_SETTLEMENT_TOTALS_INVALID");
    e.status = 409;
    e.code = "BILL_REVISION_SETTLEMENT_TOTALS_INVALID";
    throw e;
  }
  return { billTotalBeforeRounding, roundOffAmount, grandTotalPayable };
}

export function assertBillRevisionReconciles(rev) {
  const fail = (code) => {
    const e = new Error(code);
    e.status = 409;
    e.code = code;
    throw e;
  };
  const money = value => Math.round((Number(value) || 0) * 100) / 100;
  const near = (a, b) => Math.abs(money(a) - money(b)) <= 0.02;
  if (!rev || !rev.id || !Array.isArray(rev.items) || !Array.isArray(rev.fiscalSections)) {
    fail("BILL_REVISION_SNAPSHOT_INCOMPLETE");
  }
  const sections = rev.fiscalSections.filter(section => section && Array.isArray(section.items));
  const sectionItems = sections.flatMap(section => section.items);
  if (sectionItems.length !== rev.items.length) fail("BILL_REVISION_LINE_COUNT_MISMATCH");

  const signature = item => JSON.stringify([
    String(item.lineItemId || item.lineId || item.id || item.itemCode || item.itemId || item.name || ""),
    String(item.itemCode || item.itemId || ""),
    money(item.quantity ?? item.qty ?? 1),
    money(item.price ?? item.unitPrice ?? item.rate ?? 0),
    money(item.lineTotal ?? item.totalAmount ?? item.amount ??
      (Number(item.quantity ?? item.qty ?? 1) * Number(item.price ?? item.unitPrice ?? item.rate ?? 0)))
  ]);
  const counts = list => {
    const map = new Map();
    for (const item of list) map.set(signature(item), (map.get(signature(item)) || 0) + 1);
    return map;
  };
  const sourceCounts = counts(rev.items);
  const fiscalCounts = counts(sectionItems);
  if (sourceCounts.size !== fiscalCounts.size
    || [...sourceCounts].some(([key, count]) => fiscalCounts.get(key) !== count)) {
    fail("BILL_REVISION_LINE_CONTENT_MISMATCH");
  }

  for (const section of sections) {
    const lineSubtotal = section.items.reduce((sum, item) =>
      sum + money(item.lineTotal ?? item.totalAmount ?? item.amount ??
        (Number(item.quantity ?? item.qty ?? 1) * Number(item.price ?? item.unitPrice ?? item.rate ?? 0))), 0);
    if (!near(lineSubtotal, section.subtotal)) fail("BILL_FISCAL_SECTION_SUBTOTAL_MISMATCH");
  }

  const sectionSum = key => sections.reduce((sum, section) => sum + money(section[key]), 0);
  for (const [sectionKey, revisionKey] of [
    ["subtotal", "grossSales"], ["discounts", "discountsTotal"],
    ["taxableAmount", "taxableAmount"], ["totalTax", "totalTax"]
  ]) {
    if (rev[revisionKey] !== undefined && !near(sectionSum(sectionKey), rev[revisionKey])) {
      fail("BILL_FISCAL_SECTION_TOTAL_MISMATCH");
    }
  }
  // Older persisted revisions may not have the bill-level tax/service-charge
  // summary fields even though their fiscal sections (and charges snapshot) do.
  // Reconcile from the fiscal sections first; use bill-level values only as a
  // fallback. This keeps invoice issuance tied to the saved revision without
  // rebuilding it from live orders or current tax configuration.
  const sectionTaxable = sectionSum("taxableAmount");
  const sectionTax = sectionSum("totalTax");
  const hasSectionTotals = sections.length > 0
    && sections.every(section => Number.isFinite(Number(section.taxableAmount))
      && Number.isFinite(Number(section.totalTax)));
  const taxableForGrand = hasSectionTotals ? sectionTaxable : money(rev.taxableAmount || 0);
  const taxForGrand = hasSectionTotals ? sectionTax : money(rev.totalTax || 0);
  const chargeSnapshot = Array.isArray(rev.charges)
    ? rev.charges.filter(charge => String(charge?.type || "").toUpperCase() === "SERVICE_CHARGE")
        .reduce((sum, charge) => sum + money(charge.amount), 0)
    : 0;
  const serviceChargeForGrand = rev.serviceChargeAmount !== undefined && rev.serviceChargeAmount !== null
    ? money(rev.serviceChargeAmount)
    : (chargeSnapshot > 0 ? money(chargeSnapshot) : sectionSum("serviceChargeAmount"));
  const expectedGrand = money(taxableForGrand + taxForGrand + serviceChargeForGrand);
  if (!near(expectedGrand, rev.grandTotal)) {
    const e = new Error(`BILL_GRAND_TOTAL_MISMATCH: expected ${expectedGrand.toFixed(2)}, saved ${money(rev.grandTotal).toFixed(2)} (taxable ${taxableForGrand.toFixed(2)}, tax ${taxForGrand.toFixed(2)}, service charge ${serviceChargeForGrand.toFixed(2)})`);
    e.status = 409;
    e.code = "BILL_GRAND_TOTAL_MISMATCH";
    throw e;
  }
  if (rev.billTotalBeforeRounding !== undefined && !near(rev.billTotalBeforeRounding, rev.grandTotal)) {
    fail("BILL_PRE_ROUNDING_TOTAL_MISMATCH");
  }
  if (rev.grandTotalPayable !== undefined
    && !near(Number(rev.billTotalBeforeRounding ?? rev.grandTotal) + Number(rev.roundOffAmount || 0), rev.grandTotalPayable)) {
    fail("BILL_ROUND_OFF_RECONCILIATION_FAILED");
  }
  return true;
}

export function buildSettlementFingerprint({
  sessionId,
  entries = [],
  discountRecords = [],
  includeServiceCharge = true,
  closeSession = false,
  registerId = null,
  settlementType = "STANDARD",
  waiver = null,
  complimentaryReason = ""
}) {
  const canonical = {
    sessionId: String(sessionId || ""),
    settlementType: String(settlementType || "STANDARD").toUpperCase(),
    entries: (Array.isArray(entries) ? entries : []).map((en) => ({
      paymentMethod: String(en.paymentMethod || "").toUpperCase(),
      amountPaise: Math.round((Number(en.amount) || 0) * 100),
      referenceNo: String(en.referenceNo || "").trim()
    })),
    discountRecords: Array.isArray(discountRecords) ? discountRecords : [],
    includeServiceCharge: Boolean(includeServiceCharge),
    closeSession: Boolean(closeSession),
    registerId: registerId ? String(registerId) : null,
    waiver: waiver && (waiver.waiveRemaining || Number(waiver.amount) > 0)
      ? {
          waiveRemaining: Boolean(waiver.waiveRemaining),
          amountPaise: waiver.amount != null ? Math.round((Number(waiver.amount) || 0) * 100) : null,
          reason: String(waiver.reason || "").trim()
        }
      : null,
    complimentaryReason: String(complimentaryReason || "").trim()
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function issueAuthoritativeInvoicesForRevision(client, {
  tenantId,
  sessionId,
  rev,
  correlationId = null,
  actorId = null,
  actorName = null
}) {
  assertBillRevisionReconciles(rev);
  const fy = getCurrentFinancialYear();
  const fiscalSecs = Array.isArray(rev.fiscalSections) ? rev.fiscalSections : [];
  const foodSec = fiscalSecs.find(s => s.section === "FOOD") || null;
  const barSec = fiscalSecs.find(s => s.section === "BAR") || null;
  const hasFood = Boolean(foodSec && foodSec.items.length > 0);
  const hasBar = Boolean(barSec && barSec.items.length > 0);
  const split = calculateSplitInvoiceTotals(foodSec || {}, barSec || {}, rev.serviceChargeAmount || 0);
  const isSplit = hasFood && hasBar;
  const expectedClasses = isSplit ? ["FOOD", "BAR"] : [hasBar ? "BAR" : "FOOD"];

  // Fail closed if an existing ISSUED invoice for this session has an incompatible bill_class
  const allIssuedRes = await client.query(
    `SELECT id, invoice_number, bill_class
     FROM anchor_local_invoices
     WHERE tenant_id=$1 AND session_id=$2 AND status='ISSUED'
     FOR UPDATE`,
    [tenantId, sessionId]
  );
  const incompatible = (allIssuedRes.rows || []).filter(r => !expectedClasses.includes(String(r.bill_class || "").toUpperCase()));
  if (incompatible.length > 0) {
    const e = new Error(`INVOICE_CLASS_MISMATCH: existing ${incompatible[0].bill_class} invoice ${incompatible[0].invoice_number} conflicts with expected ${expectedClasses.join("+")}`);
    e.status = 409;
    e.code = "INVOICE_CLASS_MISMATCH";
    throw e;
  }

  const invoices = [];
  const createInvoice = async (billClass, sec, total, svcCharge, prefix) => {
    const existingClassInv = await client.query(
      `SELECT id, invoice_number, bill_revision_id, data
       FROM anchor_local_invoices
       WHERE tenant_id=$1 AND session_id=$2 AND bill_class=$3 AND status='ISSUED'
       LIMIT 1 FOR UPDATE`,
      [tenantId, sessionId, billClass]
    );
    const reusedRow = existingClassInv.rows?.[0] || null;
    if (reusedRow) {
      const existingRevisionId = reusedRow.data?.billRevisionId || reusedRow.data?.bill_revision_id || null;
      const storedRevisionId = reusedRow.bill_revision_id || existingRevisionId;
      if (storedRevisionId && storedRevisionId !== rev.id) {
        const e = new Error(`ISSUED_INVOICE_REVISION_CONFLICT:${billClass}:${storedRevisionId}:${rev.id}`);
        e.status = 409;
        e.code = "ISSUED_INVOICE_REVISION_CONFLICT";
        throw e;
      }
      // An issued fiscal document is an immutable snapshot. A retry for the
      // same revision returns it; it never rewrites its financial payload.
      if (reusedRow.data && typeof reusedRow.data === "object") {
        invoices.push(reusedRow.data);
        return;
      }
      const e = new Error(`ISSUED_INVOICE_SNAPSHOT_MISSING:${billClass}:${reusedRow.id}`);
      e.status = 409;
      e.code = "ISSUED_INVOICE_SNAPSHOT_MISSING";
      throw e;
    }
    const invNo = await allocateInvoiceNumber(client, tenantId, fy, prefix);
    const invId = `inv-${randomUUID()}`;
    const settlementPreRoundTotal = roundMoney(rev.billTotalBeforeRounding ?? rev.grandTotal);
    const settlementRoundOff = roundMoney(
      rev.roundOffAmount ?? (
        rev.grandTotalPayable != null
          ? Number(rev.grandTotalPayable) - settlementPreRoundTotal
          : 0
      )
    );
    const invRoundOff = isSplit ? 0 : settlementRoundOff;
    const invPayable = isSplit ? total : roundMoney(rev.grandTotalPayable ?? (settlementPreRoundTotal + settlementRoundOff));
    const invoiceCharges = (Array.isArray(sec.charges) ? sec.charges : [])
      .filter(charge => String(charge?.type || "").toUpperCase() !== "SERVICE_CHARGE");
    if (Number(svcCharge) > 0) {
      invoiceCharges.push({
        type: "SERVICE_CHARGE",
        rate: Number(rev.serviceChargePercent) || 0,
        amount: roundMoney(svcCharge)
      });
    }
    const invData = {
      ...(reusedRow?.data && typeof reusedRow.data === "object" ? reusedRow.data : {}),
      id: invId, tenantId, sessionId, billRevisionId: rev.id, billNumber: rev.billNumber,
      invoiceNumber: invNo, billClass, financialYear: fy, tableCode: rev.tableCode,
      items: sec.items, grossSales: sec.subtotal, discountsTotal: sec.discounts,
      discountRecords: allocateSectionDiscountRecords(rev.discountRecords || [], sec.discounts || 0, rev.discountsTotal || 0, sec.items),
      taxableAmount: sec.taxableAmount, totalTax: sec.totalTax,
      // Keep the exact tax breakdown from the approved fiscal section so
      // official FOOD/GST and BAR/VAT invoices show the tax rows, not only a
      // tax-inclusive grand total. Service charge remains a separate line.
      taxLines: Array.isArray(sec.taxLines) ? sec.taxLines : [],
      charges: invoiceCharges,
      cgstAmount: sec.cgstAmount,
      sgstAmount: sec.sgstAmount,
      igstAmount: sec.igstAmount,
      vatAmount: sec.vatAmount,
      serviceChargeAmount: svcCharge, grandTotal: total,
      // Legacy revisions may omit billTotalBeforeRounding. Their saved
      // grandTotal is the pre-rounding amount; roundOffAmount is stored
      // separately and applied below to derive grandTotalPayable.
      billTotalBeforeRounding: isSplit ? total : roundMoney(rev.billTotalBeforeRounding ?? rev.grandTotal),
      roundOffAmount: invRoundOff,
      grandTotalPayable: invPayable,
      settlementBillTotalBeforeRounding: roundMoney(rev.billTotalBeforeRounding ?? rev.grandTotal),
      settlementRoundOffAmount: settlementRoundOff,
      settlementGrandTotalPayable: rev.grandTotalPayable,
      roundOffAllocationPolicy: isSplit ? "SETTLEMENT_LEVEL_UNALLOCATED_TO_SPLIT_INVOICE" : "CEILING_WHOLE_RUPEE",
      cashierId: reusedRow?.data?.cashierId || actorId || null,
      cashierName: reusedRow?.data?.cashierName || actorName || null,
      status: "ISSUED", correlationId: correlationId || reusedRow?.data?.correlationId || null,
      issuedAt: reusedRow?.data?.issuedAt || new Date().toISOString()
    };
    if (reusedRow) {
      await client.query(
        `UPDATE anchor_local_invoices
         SET bill_revision_id=$1, bill_number=$2, financial_year=$3,
             gross_sales=$4, discounts_total=$5, taxable_amount=$6, tax_total=$7,
             service_charge_amount=$8, grand_total=$9,
             bill_total_before_rounding=$10, round_off_amount=$11, grand_total_payable=$12,
             correlation_id=COALESCE($13, correlation_id), data=$14::jsonb
         WHERE id=$15 AND tenant_id=$16`,
        [rev.id, rev.billNumber, fy, sec.subtotal, sec.discounts, sec.taxableAmount, sec.totalTax, svcCharge, total, invData.billTotalBeforeRounding, invRoundOff, invPayable, correlationId, JSON.stringify(invData), invId, tenantId]
      );
    } else {
      await client.query(
        `INSERT INTO anchor_local_invoices
         (id, tenant_id, session_id, bill_revision_id, invoice_number, bill_number, bill_class, financial_year, gross_sales, discounts_total, taxable_amount, tax_total, service_charge_amount, grand_total, bill_total_before_rounding, round_off_amount, grand_total_payable, status, correlation_id, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'ISSUED',$18,$19::jsonb)`,
        [invId, tenantId, sessionId, rev.id, invNo, rev.billNumber, billClass, fy, sec.subtotal, sec.discounts, sec.taxableAmount, sec.totalTax, svcCharge, total, invData.billTotalBeforeRounding, invRoundOff, invPayable, correlationId, JSON.stringify(invData)]
      );
    }
    invoices.push(invData);
  };

  if (hasFood && hasBar) {
    await createInvoice("FOOD", foodSec, split.foodGrandTotal, split.foodServiceChargeAmount, "INV");
    await createInvoice("BAR", barSec, split.barGrandTotal, split.barServiceChargeAmount, "BAR");
  } else if (hasBar) {
    await createInvoice("BAR", barSec, rev.grandTotal, rev.serviceChargeAmount, "BAR");
  } else {
    await createInvoice("FOOD", foodSec, rev.grandTotal, rev.serviceChargeAmount, "INV");
  }
  return { invoices, isSplit, split, expectedClasses };
}

export async function issueSessionInvoices(client, {
  tenantId,
  actorId,
  actorName = null,
  sessionId,
  discountRecords = null,
  includeServiceCharge = null,
  correlationId = null
}) {
  const sessRes = await client.query(
    "SELECT id, status, bill_status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
    [sessionId, tenantId]
  );
  if (!sessRes.rowCount) { const e = new Error("SESSION_NOT_FOUND"); e.status = 404; throw e; }

  const latestRevRes = await client.query(
    "SELECT id, data FROM anchor_local_bill_revisions WHERE tenant_id=$1 AND session_id=$2 ORDER BY revision_number DESC LIMIT 1 FOR UPDATE",
    [tenantId, sessionId]
  );
  let rev = latestRevRes.rows?.[0]?.data || null;
  if (rev && latestRevRes.rows?.[0]?.id && rev.id && latestRevRes.rows[0].id !== rev.id) {
    const e = new Error("BILL_REVISION_ID_MISMATCH");
    e.status = 409;
    e.code = "BILL_REVISION_ID_MISMATCH";
    throw e;
  }
  if (!rev) {
    // Legacy sessions without a persisted bill snapshot get exactly one
    // authoritative revision. Once present, it is never rebuilt from orders
    // merely because the caller sends an empty discount array/default flag.
    rev = await generateBillRevision(client, {
      tenantId, actorId, sessionId,
      discountRecords: Array.isArray(discountRecords) ? discountRecords : [],
      includeServiceCharge: includeServiceCharge === null ? true : Boolean(includeServiceCharge)
    });
  }
  if (rev.sessionId !== sessionId || (rev.tenantId && rev.tenantId !== tenantId)) {
    const e = new Error("BILL_REVISION_SCOPE_MISMATCH");
    e.status = 409;
    e.code = "BILL_REVISION_SCOPE_MISMATCH";
    throw e;
  }
  const revisionStatus = String(rev.revisionStatus || rev.revision_status || "GENERATED").toUpperCase();
  if (["SUPERSEDED", "CANCELLED"].includes(revisionStatus)) {
    const e = new Error("BILL_REVISION_NOT_ISSUABLE");
    e.status = 409;
    e.code = "BILL_REVISION_NOT_ISSUABLE";
    throw e;
  }

  const issued = await issueAuthoritativeInvoicesForRevision(client, { tenantId, sessionId, rev, correlationId, actorId, actorName });
  await client.query(
    `UPDATE anchor_local_bill_revisions
     SET invoice_status='ISSUED', data = COALESCE(data, '{}'::jsonb) || '{"invoiceStatus":"ISSUED"}'::jsonb, updated_at=NOW()
     WHERE id=$1`,
    [rev.id]
  );
  return { billRevision: rev, ...issued };
}

export async function settleSessionAndIssueInvoices(client, {
  tenantId, actorId, actorName = "Cashier", sessionId, entries = [],
  discountRecords = [], includeServiceCharge = true, correlationId, closeSession = false, registerId = null,
  settlementType = "STANDARD", waiver = null, complimentaryReason = ""
}) {
  const reqSettlementType = String(settlementType || "STANDARD").toUpperCase();
  const requestFingerprint = buildSettlementFingerprint({
    sessionId, entries, discountRecords, includeServiceCharge, closeSession, registerId,
    settlementType: reqSettlementType, waiver, complimentaryReason
  });

  // 1. Idempotency replay check (check settlements first, then invoices)
  const existingSettle = await client.query(
    `SELECT id, bill_revision_id, grand_total, tendered_total, bill_total_before_rounding, round_off_amount, grand_total_payable, status, request_fingerprint, data
     FROM anchor_local_settlements WHERE tenant_id=$1 AND correlation_id=$2`,
    [tenantId, correlationId]
  );
  const existingInv = await client.query(
    "SELECT id, invoice_number, bill_class, grand_total, data FROM anchor_local_invoices WHERE tenant_id=$1 AND correlation_id=$2 ORDER BY bill_class",
    [tenantId, correlationId]
  );
  if ((existingSettle.rowCount > 0 && existingSettle.rows[0]) || existingInv.rowCount > 0) {
    const settlementRow = existingSettle.rows?.[0] || null;
    if (settlementRow?.request_fingerprint && settlementRow.request_fingerprint !== requestFingerprint) {
      const e = new Error("IDEMPOTENCY_KEY_REUSED");
      e.status = 409;
      e.code = "IDEMPOTENCY_KEY_REUSED";
      throw e;
    }
    const existingPay = await client.query(
      "SELECT id, payment_method, amount, reference_no, settlement_id, data FROM anchor_local_payments WHERE tenant_id=$1 AND correlation_id=$2 ORDER BY created_at",
      [tenantId, correlationId]
    );
    const existingAlloc = settlementRow
      ? await client.query(
          "SELECT id, settlement_id, payment_id, invoice_id, bill_class, allocation_type, allocated_amount FROM anchor_local_payment_allocations WHERE tenant_id=$1 AND settlement_id=$2 ORDER BY id",
          [tenantId, settlementRow.id]
        )
      : { rows: [] };
    const existingRev = settlementRow?.bill_revision_id
      ? await client.query("SELECT data FROM anchor_local_bill_revisions WHERE id=$1", [settlementRow.bill_revision_id])
      : { rows: [] };
    const existingSess = await client.query(
      "SELECT id, status, bill_status, closed_at FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2",
      [sessionId, tenantId]
    );
    return {
      replayed: true,
      settlementId: settlementRow?.id || existingPay.rows?.[0]?.settlement_id || null,
      settlementType: settlementRow?.data?.settlementType || "STANDARD",
      waivedAmount: Number(settlementRow?.data?.waivedAmount || 0),
      complimentaryAmount: Number(settlementRow?.data?.complimentaryAmount || 0),
      billTotalBeforeRounding: settlementRow ? Number(settlementRow.bill_total_before_rounding) : null,
      roundOffAmount: settlementRow ? Number(settlementRow.round_off_amount) : null,
      grandTotalPayable: settlementRow ? Number(settlementRow.grand_total_payable) : null,
      billRevision: existingRev.rows?.[0]?.data || null,
      invoices: existingInv.rows.map(r => r.data),
      payments: existingPay.rows,
      allocations: existingAlloc.rows,
      session: existingSess.rows?.[0] || null
    };
  }

  // 2. Lock session row & reject if already settled under another correlationId
  const sessRes = await client.query(
    "SELECT id, table_code, status, bill_status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
    [sessionId, tenantId]
  );
  if (!sessRes.rowCount) { const e = new Error("SESSION_NOT_FOUND"); e.status = 404; throw e; }
  const sessRow = sessRes.rows[0];
  if (["PAYMENT_RECEIVED", "CLOSED"].includes(String(sessRow.status || "").toUpperCase()) || String(sessRow.bill_status || "").toUpperCase() === "PAID") {
    const e = new Error("SESSION_ALREADY_PAID"); e.status = 409; throw e;
  }

  const approvedRevRes = await client.query(
    `SELECT id, data, grand_total, bill_total_before_rounding, round_off_amount, grand_total_payable
     FROM anchor_local_bill_revisions
     WHERE tenant_id=$1 AND session_id=$2
     ORDER BY revision_number DESC LIMIT 1 FOR UPDATE`,
    [tenantId, sessionId]
  );
  const approvedRevisionRow = approvedRevRes.rows?.[0] || null;
  let rev = approvedRevisionRow?.data || null;
  // The relational columns are the durable settlement ledger. Older JSON
  // snapshots may omit round-off fields, so hydrate only missing values from
  // those columns before validating the tendered amount.
  if (rev && approvedRevisionRow) {
    rev = {
      ...rev,
      ...(rev.grandTotal == null && approvedRevisionRow.grand_total != null
        ? { grandTotal: Number(approvedRevisionRow.grand_total) } : {}),
      ...(rev.billTotalBeforeRounding == null && approvedRevisionRow.bill_total_before_rounding != null
        ? { billTotalBeforeRounding: Number(approvedRevisionRow.bill_total_before_rounding) } : {}),
      ...(rev.roundOffAmount == null && approvedRevisionRow.round_off_amount != null
        ? { roundOffAmount: Number(approvedRevisionRow.round_off_amount) } : {}),
      ...(rev.grandTotalPayable == null && approvedRevisionRow.grand_total_payable != null
        ? { grandTotalPayable: Number(approvedRevisionRow.grand_total_payable) } : {})
    };
  }
  if (!rev) {
    // Legacy fallback only: create the first snapshot when no bill revision
    // exists. Once a cashier revision exists, settlement must use it verbatim.
    rev = await generateBillRevision(client, { tenantId, actorId, sessionId, discountRecords, includeServiceCharge });
  } else {
    // A persisted row with {} (or an incomplete JSON payload) is not a usable
    // bill snapshot. Never regenerate it from live orders: that could discard
    // cashier edits. Stop before invoice/payment writes with a diagnosable 409.
    if (!rev || typeof rev !== "object" || !rev.id
      || !Array.isArray(rev.items) || !Array.isArray(rev.fiscalSections)) {
      const e = new Error("BILL_REVISION_SNAPSHOT_INCOMPLETE");
      e.status = 409;
      e.code = "BILL_REVISION_SNAPSHOT_INCOMPLETE";
      throw e;
    }
    if (rev.sessionId !== sessionId || (rev.tenantId && rev.tenantId !== tenantId)
      || (approvedRevRes.rows?.[0]?.id && rev.id && approvedRevRes.rows[0].id !== rev.id)) {
      const e = new Error("BILL_REVISION_SCOPE_MISMATCH");
      e.status = 409;
      e.code = "BILL_REVISION_SCOPE_MISMATCH";
      throw e;
    }
    const status = String(rev.revisionStatus || rev.revision_status || "GENERATED").toUpperCase();
    if (["SUPERSEDED", "CANCELLED"].includes(status)) {
      const e = new Error("BILL_REVISION_NOT_SETTLEABLE");
      e.status = 409;
      e.code = "BILL_REVISION_NOT_SETTLEABLE";
      throw e;
    }
  }
  const isComplimentary = reqSettlementType === "COMPLIMENTARY";
  const hasWaiver = Boolean(waiver && (waiver.waiveRemaining || Number(waiver.amount) > 0));
  const cleanCompReason = String(complimentaryReason || "").trim();
  const cleanWaiverReason = String((waiver && waiver.reason) || "").trim();

  const rawEntries = Array.isArray(entries) ? entries : [];
  const normalizedEntries = rawEntries.map(en => ({
    paymentMethod: String(en.paymentMethod || "").toUpperCase(),
    amount: roundMoney(en.amount),
    referenceNo: String(en.referenceNo || "").trim()
  }));
  if (normalizedEntries.some(e => !["CASH", "UPI", "CARD"].includes(e.paymentMethod) || e.amount <= 0)) {
    const e = new Error("INVALID_PAYMENT_ENTRIES"); e.status = 400; throw e;
  }

  const tenderedPaise = normalizedEntries.reduce((s, e) => s + Math.round(e.amount * 100), 0);
  const tendered = roundMoney(tenderedPaise / 100);
  const settlementTotals = resolveBillRevisionSettlementTotals(rev);
  const {
    billTotalBeforeRounding: settlementBillTotalBeforeRounding,
    roundOffAmount: settlementRoundOffAmount,
    grandTotalPayable: settlementGrandTotalPayable
  } = settlementTotals;
  const payablePaise = Math.round(settlementGrandTotalPayable * 100);
  let waivedPaise = 0;
  let complimentaryPaise = 0;
  let effectiveSettlementType = "STANDARD";

  if (isComplimentary) {
    if (!cleanCompReason) {
      const e = new Error("COMPLIMENTARY_REASON_REQUIRED"); e.status = 400; throw e;
    }
    if (normalizedEntries.length > 0) {
      const e = new Error("COMPLIMENTARY_CANNOT_HAVE_PAYMENTS"); e.status = 400; throw e;
    }
    complimentaryPaise = payablePaise;
    effectiveSettlementType = "COMPLIMENTARY";
  } else if (hasWaiver) {
    if (!cleanWaiverReason) {
      const e = new Error("WAIVER_REASON_REQUIRED"); e.status = 400; throw e;
    }
    if (tenderedPaise > payablePaise) {
      const e = new Error(`PAYMENT_EXCEEDS_PAYABLE_${settlementGrandTotalPayable}_GOT_${tendered}`); e.status = 400; throw e;
    }
    waivedPaise = payablePaise - tenderedPaise;
    if (waivedPaise <= 0) {
      const e = new Error("NO_REMAINING_BALANCE_TO_WAIVE"); e.status = 400; throw e;
    }
    effectiveSettlementType = "SETTLED_WITH_WAIVER";
  } else {
    if (!normalizedEntries.length) {
      const e = new Error("INVALID_PAYMENT_ENTRIES"); e.status = 400; throw e;
    }
    if (tenderedPaise !== payablePaise) {
      const e = new Error(`PAYMENT_MISMATCH_EXPECTED_${settlementGrandTotalPayable}_GOT_${tendered}`);
      e.status = 400;
      throw e;
    }
  }
  const waivedAmount = roundMoney(waivedPaise / 100);
  const complimentaryAmount = roundMoney(complimentaryPaise / 100);

  const { invoices } = await issueAuthoritativeInvoicesForRevision(client, {
    tenantId,
    sessionId,
    rev,
    correlationId,
    actorId,
    actorName
  });

  const settledAt = new Date().toISOString();
  const settlementId = `SET-${randomUUID().slice(0, 8).toUpperCase()}`;
  await client.query(
    `INSERT INTO anchor_local_settlements
     (id, tenant_id, session_id, bill_revision_id, correlation_id, request_fingerprint, grand_total, tendered_total, bill_total_before_rounding, round_off_amount, grand_total_payable, status, settled_by, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SETTLED',$12,$13::jsonb)`,
    [settlementId, tenantId, sessionId, rev.id, correlationId, requestFingerprint, rev.grandTotal, tendered, settlementBillTotalBeforeRounding, settlementRoundOffAmount, settlementGrandTotalPayable, actorId, JSON.stringify({
      settlementId,
      settlementType: effectiveSettlementType,
      billNumber: rev.billNumber,
      invoiceCount: invoices.length,
      billTotalBeforeRounding: settlementBillTotalBeforeRounding,
      roundOffAmount: settlementRoundOffAmount,
      grandTotalPayable: settlementGrandTotalPayable,
      tenderedTotal: tendered,
      waivedAmount,
      waiverReason: cleanWaiverReason || null,
      complimentaryAmount,
      complimentaryReason: cleanCompReason || null,
      authorizedBy: actorId,
      authorizedByName: actorName,
      settledAt
    })]
  );

  let waiverRecord = null;
  if (waivedPaise > 0) {
    const waiverId = `WVR-${randomUUID().slice(0, 8).toUpperCase()}`;
    waiverRecord = {
      id: waiverId,
      waiverId,
      tenantId,
      sessionId,
      billRevisionId: rev.id,
      billNumber: rev.billNumber,
      invoiceNumbers: invoices.map(i => i.invoiceNumber),
      amount: waivedAmount,
      reason: cleanWaiverReason,
      cashierId: actorId,
      cashierName: actorName,
      settlementId,
      correlationId,
      status: "RECORDED",
      createdAt: new Date().toISOString()
    };
    await client.query(
      `INSERT INTO anchor_local_commercial_waivers
       (id, tenant_id, session_id, bill_revision_id, waiver_type, amount, status, data, updated_at)
       VALUES ($1,$2,$3,$4,'BALANCE_WAIVER',$5,'RECORDED',$6::jsonb,NOW())`,
      [waiverId, tenantId, sessionId, rev.id, waivedAmount, JSON.stringify(waiverRecord)]
    );
  }

  const payments = [];
  for (const en of normalizedEntries) {
    const payId = `pay-${randomUUID()}`;
    const payData = {
      id: payId, tenantId, sessionId,
      invoiceId: invoices.length === 1 ? invoices[0].id : null,
      invoiceNumber: invoices.map(i => i.invoiceNumber).join(" + "),
      billNumber: rev.billNumber, settlementId, correlationId,
      amount: en.amount, paymentMethod: en.paymentMethod, referenceNo: en.referenceNo,
      billTotalBeforeRounding: settlementBillTotalBeforeRounding,
      roundOffAmount: settlementRoundOffAmount,
      grandTotalPayable: settlementGrandTotalPayable,
      receivedBy: actorId, receivedByName: actorName, receivedAt: settledAt, status: "SETTLED"
    };
    payments.push(payData);
  }

  const allocations = payments.length > 0
    ? allocatePaymentsToInvoices(payments, invoices, waivedPaise > 0 ? 0 : settlementRoundOffAmount)
    : [];
  for (const payData of payments) {
    const payAllocs = allocations.filter(a => a.paymentId === payData.id);
    const enrichedPay = { ...payData, allocations: payAllocs };
    await client.query(
      `INSERT INTO anchor_local_payments
       (id, tenant_id, session_id, invoice_id, bill_number, invoice_number, settlement_id, correlation_id, amount, payment_method, reference_no, bill_total_before_rounding, round_off_amount, grand_total_payable, status, received_by, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'SETTLED',$15,$16::jsonb)`,
      [payData.id, tenantId, sessionId, payData.invoiceId, rev.billNumber, payData.invoiceNumber, settlementId, correlationId, payData.amount, payData.paymentMethod, payData.referenceNo, settlementBillTotalBeforeRounding, settlementRoundOffAmount, settlementGrandTotalPayable, actorId, JSON.stringify(enrichedPay)]
    );
  }

  for (const alloc of allocations) {
    await client.query(
      `INSERT INTO anchor_local_payment_allocations
       (id, tenant_id, settlement_id, payment_id, invoice_id, bill_class, allocation_type, allocated_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [alloc.id, tenantId, settlementId, alloc.paymentId, alloc.invoiceId, alloc.billClass, alloc.allocationType || "INVOICE", alloc.allocatedAmount]
    );
  }

  // Unambiguous cash-register selection & atomic posting
  const regRes = registerId
    ? await client.query(
        `SELECT id, register_id, cash_in, expected_closing
         FROM anchor_local_cash_registers
         WHERE tenant_id=$1 AND (id=$2 OR register_id=$2) AND business_unit='RESTAURANT' AND status='OPEN'
         FOR UPDATE`,
        [tenantId, String(registerId)]
      )
    : await client.query(
        `SELECT id, register_id, cash_in, expected_closing
         FROM anchor_local_cash_registers
         WHERE tenant_id=$1 AND business_unit='RESTAURANT' AND status='OPEN'
         ORDER BY opened_at DESC FOR UPDATE`,
        [tenantId]
      );
  if (registerId && (!regRes.rowCount || !regRes.rows[0])) {
    const e = new Error("REGISTER_NOT_OPEN_OR_NOT_FOUND"); e.status = 409; throw e;
  }
  if (!registerId && regRes.rowCount > 1 && regRes.rows[0] && regRes.rows[1]) {
    const e = new Error("AMBIGUOUS_CASH_REGISTER"); e.status = 409; throw e;
  }
  let postedRegisterId = null;
  if (regRes.rowCount > 0 && regRes.rows[0]) {
    const reg = regRes.rows[0];
    postedRegisterId = reg.register_id;
    let cashDelta = 0;
    for (let idx = 0; idx < payments.length; idx++) {
      const p = payments[idx];
      const rtxnId = `rtxn_${settlementId}_${idx}`;
      const rtxnCorr = `${correlationId}:${idx}`;
      await client.query(
        `INSERT INTO anchor_local_register_transactions
         (id, tenant_id, register_id, business_unit, transaction_type, payment_method, amount, reference_type, reference_id, correlation_id, performed_by, data)
         VALUES ($1,$2,$3,'RESTAURANT','SALE',$4,$5,'SETTLEMENT',$6,$7,$8,$9::jsonb)
         ON CONFLICT DO NOTHING`,
        [rtxnId, tenantId, reg.register_id, p.paymentMethod, p.amount, settlementId, rtxnCorr, actorId, JSON.stringify({ settlementId, paymentId: p.id, billNumber: rev.billNumber, settlementCorrelationId: correlationId })]
      );
      if (p.paymentMethod === "CASH") cashDelta = roundMoney(cashDelta + p.amount);
    }
    if (cashDelta > 0) {
      await client.query(
        `UPDATE anchor_local_cash_registers
         SET cash_in = cash_in + $1, expected_closing = expected_closing + $1
         WHERE id=$2 AND tenant_id=$3`,
        [cashDelta, reg.id, tenantId]
      );
    }
  }

  await client.query(
    `UPDATE anchor_local_bill_revisions
     SET invoice_status='ISSUED', payment_status='PAID',
         data = COALESCE(data, '{}'::jsonb) || $2::jsonb,
         updated_at=NOW()
     WHERE id=$1`,
    [rev.id, JSON.stringify({
      invoiceStatus: "ISSUED",
      paymentStatus: "PAID",
      settlementType: effectiveSettlementType,
      waivedAmount,
      waiverReason: cleanWaiverReason || null,
      complimentaryAmount,
      complimentaryReason: cleanCompReason || null
    })]
  );
  const nextSessionStatus = closeSession ? "CLOSED" : "PAYMENT_RECEIVED";
  const sessUpdRes = await client.query(
    `UPDATE anchor_local_table_sessions
     SET status=$1, bill_status='PAID',
         closed_at=CASE WHEN $1='CLOSED' AND closed_at IS NULL THEN NOW() ELSE closed_at END,
         data = COALESCE(data, '{}'::jsonb) || $4::jsonb,
         updated_at=NOW()
     WHERE id=$2 AND tenant_id=$3
     RETURNING id, status, bill_status, closed_at`,
    [nextSessionStatus, sessionId, tenantId, JSON.stringify({
      settlementType: effectiveSettlementType,
      amountCollected: tendered,
      waivedAmount,
      complimentaryAmount
    })]
  );
  if (isComplimentary) {
    await client.query(
      "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details) VALUES ($1,$2,'COMPLIMENTARY_SETTLED','table_session',$3,$4,$5::jsonb)",
      [tenantId, actorId, sessionId, correlationId, JSON.stringify({ settlementId, reason: cleanCompReason, amount: complimentaryAmount, authorizedBy: actorId, authorizedByName: actorName, invoiceNumbers: invoices.map(i => i.invoiceNumber) })]
    );
  }
  if (waivedPaise > 0) {
    await client.query(
      "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details) VALUES ($1,$2,'COMMERCIAL_WAIVER_RECORDED','table_session',$3,$4,$5::jsonb)",
      [tenantId, actorId, sessionId, correlationId, JSON.stringify({ settlementId, waiverId: waiverRecord?.id || null, amount: waivedAmount, reason: cleanWaiverReason, collected: tendered, invoiceNumbers: invoices.map(i => i.invoiceNumber) })]
    );
  }
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details) VALUES ($1,$2,'SESSION_SETTLED','table_session',$3,$4,$5::jsonb)",
    [tenantId, actorId, sessionId, correlationId, JSON.stringify({ settlementId, settlementType: effectiveSettlementType, grandTotal: rev.grandTotal, tenderedTotal: tendered, waivedAmount, complimentaryAmount, invoiceCount: invoices.length, allocationCount: allocations.length, closed: Boolean(closeSession) })]
  );
  return {
    replayed: false,
    billRevision: rev,
    invoices,
    payments,
    allocations,
    waiver: waiverRecord,
    settlementId,
    settlementType: effectiveSettlementType,
    waivedAmount,
    complimentaryAmount,
    billTotalBeforeRounding: settlementBillTotalBeforeRounding,
    roundOffAmount: settlementRoundOffAmount,
    grandTotalPayable: settlementGrandTotalPayable,
    postedRegisterId,
    session: sessUpdRes.rows?.[0] || null
  };
}

/**
 * Records a controlled settlement reversal with compensating register entries
 * while preserving original payment-to-invoice allocations and round-off intact.
 */
export async function reverseSettlement(client, { tenantId, actorId, settlementId, reason = "CASHIER_REVERSAL" }) {
  const sRes = await client.query(
    "SELECT id, session_id, grand_total, bill_total_before_rounding, round_off_amount, grand_total_payable, status FROM anchor_local_settlements WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
    [tenantId, settlementId]
  );
  if (!sRes.rowCount) { const e = new Error("SETTLEMENT_NOT_FOUND"); e.status = 404; throw e; }
  const sRow = sRes.rows[0];
  if (sRow.status === "REVERSED") { const e = new Error("SETTLEMENT_ALREADY_REVERSED"); e.status = 409; throw e; }

  const regTxns = await client.query(
    "SELECT id, register_id, payment_method, amount FROM anchor_local_register_transactions WHERE tenant_id=$1 AND reference_type='SETTLEMENT' AND reference_id=$2 AND transaction_type='SALE'",
    [tenantId, settlementId]
  );
  for (let i = 0; i < regTxns.rows.length; i++) {
    const t = regTxns.rows[i];
    await client.query(
      `INSERT INTO anchor_local_register_transactions
       (id, tenant_id, register_id, business_unit, transaction_type, payment_method, amount, reference_type, reference_id, correlation_id, performed_by, data)
       VALUES ($1,$2,$3,'RESTAURANT','REFUND',$4,$5,'SETTLEMENT_REVERSAL',$6,$7,$8,$9::jsonb)
       ON CONFLICT DO NOTHING`,
      [`rrev_${settlementId}_${i}`, tenantId, t.register_id, t.payment_method, t.amount, settlementId, `rev:${settlementId}:${i}`, actorId, JSON.stringify({ settlementId, reason, roundOffAmount: Number(sRow.round_off_amount) })]
    );
    if (t.payment_method === "CASH") {
      await client.query(
        "UPDATE anchor_local_cash_registers SET refunds = refunds + $1, expected_closing = expected_closing - $1 WHERE tenant_id=$2 AND register_id=$3 AND status='OPEN'",
        [Number(t.amount), tenantId, t.register_id]
      );
    }
  }

  await client.query(
    "UPDATE anchor_local_settlements SET status='REVERSED', data=data || $1::jsonb WHERE id=$2 AND tenant_id=$3",
    [JSON.stringify({ reversedBy: actorId, reversedReason: reason, reversedAt: new Date().toISOString() }), settlementId, tenantId]
  );
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,'SETTLEMENT_REVERSED','settlement',$3,$4::jsonb)",
    [tenantId, actorId, settlementId, JSON.stringify({
      sessionId: sRow.session_id,
      reason,
      grandTotal: Number(sRow.grand_total),
      billTotalBeforeRounding: Number(sRow.bill_total_before_rounding),
      roundOffAmount: Number(sRow.round_off_amount),
      grandTotalPayable: Number(sRow.grand_total_payable)
    })]
  );
  return {
    ok: true,
    settlementId,
    status: "REVERSED",
    billTotalBeforeRounding: Number(sRow.bill_total_before_rounding),
    roundOffAmount: Number(sRow.round_off_amount),
    grandTotalPayable: Number(sRow.grand_total_payable)
  };
}
