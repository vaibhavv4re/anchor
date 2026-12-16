/**
 * Anchor LAN — Server-Authoritative Billing, Split Fiscal Invoices & Immutable Payments
 * Directly reuses taxConfigurationModel.computeBillTax() and invoiceModel.calculateSplitInvoiceTotals().
 */
import { randomUUID, createHash } from "node:crypto";
import { taxConfigurationModel } from "../../../businessos/platform/accounting/taxConfigurationModel.js";
import { calculateSplitInvoiceTotals } from "../../../businessos/platform/billing/invoiceModel.js";
import { getIstFinancialYear } from "../utils/istDate.mjs";

const roundMoney = v => Math.round((Number(v) || 0) * 100) / 100;

export function getCurrentFinancialYear(date = new Date()) {
  return getIstFinancialYear(date);
}

/**
 * Deterministically allocates settled payments across split invoices (e.g. FOOD + BAR)
 * in integer paise so SUM(allocations) === SUM(payments) without floating-point drift.
 */
export function allocatePaymentsToInvoices(payments = [], invoices = []) {
  const allocations = [];
  if (!payments.length || !invoices.length) return allocations;

  const invState = invoices.map((inv, idx) => ({
    id: inv.id,
    billClass: inv.billClass || inv.bill_class || "FOOD",
    remainingPaise: Math.max(0, Math.round((Number(inv.grandTotal ?? inv.grand_total) || 0) * 100)),
    isLast: idx === invoices.length - 1
  }));

  for (const pay of payments) {
    let payRemaining = Math.max(0, Math.round((Number(pay.amount) || 0) * 100));
    if (payRemaining <= 0) continue;

    for (const inv of invState) {
      if (payRemaining <= 0) break;
      if (inv.remainingPaise <= 0 && !inv.isLast) continue;

      const allocPaise = inv.isLast
        ? payRemaining
        : Math.min(payRemaining, inv.remainingPaise);
      if (allocPaise <= 0) continue;

      allocations.push({
        id: `alloc-${randomUUID()}`,
        paymentId: pay.id,
        invoiceId: inv.id,
        billClass: inv.billClass,
        allocatedAmount: roundMoney(allocPaise / 100)
      });
      payRemaining -= allocPaise;
      inv.remainingPaise = Math.max(0, inv.remainingPaise - allocPaise);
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
    const qty = Number(it.quantity) || 1;
    const price = Number(it.unitPrice ?? it.price) || 0;
    return {
      itemCode: it.itemCode,
      name: it.itemName || it.name || it.itemCode,
      quantity: qty,
      price,
      lineTotal: roundMoney(qty * price),
      category: it.category || m?.category || "GENERAL",
      taxProfile: it.taxProfile || m?.tax_profile || "GST_5",
      routing: it.routing || m?.routing || "KITCHEN_LINE"
    };
  });
}

export async function computeSessionBillPreview(client, { tenantId, sessionId, discountRecords = [], includeServiceCharge = true }) {
  const [items, config] = await Promise.all([
    loadSessionBillableItems(client, tenantId, sessionId),
    loadTenantTaxConfig(client, tenantId)
  ]);
  const taxResult = taxConfigurationModel.computeBillTax({
    items,
    discountRecords,
    config,
    isIntraState: true,
    tenantId,
    includeServiceCharge
  });
  return { items, taxResult };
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
  const { items, taxResult } = await computeSessionBillPreview(client, { tenantId, sessionId, discountRecords, includeServiceCharge });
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
  const payload = { id: revId, tenantId, sessionId, tableCode: sessRes.rows[0].table_code, billNumber, revisionNumber, items, discountRecords, ...taxResult };

  await client.query(
    `INSERT INTO anchor_local_bill_revisions
     (id, tenant_id, session_id, bill_number, revision_number, subtotal, discounts_total, service_charge_amount, tax_total, grand_total, revision_status, invoice_status, payment_status, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'GENERATED','NOT_ISSUED','UNPAID',$11::jsonb)`,
    [revId, tenantId, sessionId, billNumber, revisionNumber, taxResult.grossSales, taxResult.discountsTotal, taxResult.serviceChargeAmount, taxResult.totalTax, taxResult.grandTotal, JSON.stringify(payload)]
  );
  await client.query("UPDATE anchor_local_table_sessions SET bill_status='BILLED', updated_at=NOW() WHERE id=$1", [sessionId]);
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,'BILL_GENERATED','bill_revision',$3,$4::jsonb)",
    [tenantId, actorId, revId, JSON.stringify({ billNumber, revisionNumber, grandTotal: taxResult.grandTotal })]
  );
  return payload;
}

export function buildSettlementFingerprint({
  sessionId,
  entries = [],
  discountRecords = [],
  includeServiceCharge = true,
  closeSession = false,
  registerId = null
}) {
  const canonical = {
    sessionId: String(sessionId || ""),
    entries: (Array.isArray(entries) ? entries : []).map((en) => ({
      paymentMethod: String(en.paymentMethod || "").toUpperCase(),
      amountPaise: Math.round((Number(en.amount) || 0) * 100),
      referenceNo: String(en.referenceNo || "").trim()
    })),
    discountRecords: Array.isArray(discountRecords) ? discountRecords : [],
    includeServiceCharge: Boolean(includeServiceCharge),
    closeSession: Boolean(closeSession),
    registerId: registerId ? String(registerId) : null
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function settleSessionAndIssueInvoices(client, {
  tenantId, actorId, actorName = "Cashier", sessionId, entries = [],
  discountRecords = [], includeServiceCharge = true, correlationId, closeSession = false, registerId = null
}) {
  const requestFingerprint = buildSettlementFingerprint({
    sessionId, entries, discountRecords, includeServiceCharge, closeSession, registerId
  });

  // 1. Idempotency replay check (check settlements first, then invoices)
  const existingSettle = await client.query(
    "SELECT id, bill_revision_id, grand_total, tendered_total, status, request_fingerprint FROM anchor_local_settlements WHERE tenant_id=$1 AND correlation_id=$2",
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
          "SELECT id, settlement_id, payment_id, invoice_id, bill_class, allocated_amount FROM anchor_local_payment_allocations WHERE tenant_id=$1 AND settlement_id=$2 ORDER BY id",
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

  const rev = await generateBillRevision(client, { tenantId, actorId, sessionId, discountRecords, includeServiceCharge });
  const normalizedEntries = (Array.isArray(entries) ? entries : []).map(en => ({
    paymentMethod: String(en.paymentMethod || "").toUpperCase(),
    amount: roundMoney(en.amount),
    referenceNo: String(en.referenceNo || "").trim()
  }));
  if (!normalizedEntries.length || normalizedEntries.some(e => !["CASH", "UPI", "CARD"].includes(e.paymentMethod) || e.amount <= 0)) {
    const e = new Error("INVALID_PAYMENT_ENTRIES"); e.status = 400; throw e;
  }
  const tendered = roundMoney(normalizedEntries.reduce((s, e) => s + e.amount, 0));
  if (Math.abs(tendered - rev.grandTotal) > 0.5) {
    const e = new Error(`PAYMENT_MISMATCH_EXPECTED_${rev.grandTotal}_GOT_${tendered}`); e.status = 400; throw e;
  }

  const fy = getCurrentFinancialYear();
  const fiscalSecs = Array.isArray(rev.fiscalSections) ? rev.fiscalSections : [];
  const foodSec = fiscalSecs.find(s => s.section === "FOOD") || null;
  const barSec = fiscalSecs.find(s => s.section === "BAR") || null;
  const hasFood = Boolean(foodSec && foodSec.items.length > 0);
  const hasBar = Boolean(barSec && barSec.items.length > 0);
  const split = calculateSplitInvoiceTotals(foodSec || {}, barSec || {}, rev.serviceChargeAmount || 0);

  const invoices = [];
  const createInvoice = async (billClass, sec, total, svcCharge, prefix) => {
    const invNo = await allocateInvoiceNumber(client, tenantId, fy, prefix);
    const invId = `inv-${randomUUID()}`;
    const invData = {
      id: invId, tenantId, sessionId, billRevisionId: rev.id, billNumber: rev.billNumber,
      invoiceNumber: invNo, billClass, financialYear: fy, tableCode: rev.tableCode,
      items: sec.items, grossSales: sec.subtotal, discountsTotal: sec.discounts,
      taxableAmount: sec.taxableAmount, totalTax: sec.totalTax,
      serviceChargeAmount: svcCharge, grandTotal: total,
      status: "ISSUED", correlationId, issuedAt: new Date().toISOString()
    };
    await client.query(
      `INSERT INTO anchor_local_invoices
       (id, tenant_id, session_id, bill_revision_id, invoice_number, bill_number, bill_class, financial_year, gross_sales, discounts_total, taxable_amount, tax_total, service_charge_amount, grand_total, status, correlation_id, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'ISSUED',$15,$16::jsonb)`,
      [invId, tenantId, sessionId, rev.id, invNo, rev.billNumber, billClass, fy, sec.subtotal, sec.discounts, sec.taxableAmount, sec.totalTax, svcCharge, total, correlationId, JSON.stringify(invData)]
    );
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

  const settlementId = `SET-${randomUUID().slice(0, 8).toUpperCase()}`;
  await client.query(
    `INSERT INTO anchor_local_settlements
     (id, tenant_id, session_id, bill_revision_id, correlation_id, request_fingerprint, grand_total, tendered_total, status, settled_by, data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'SETTLED',$9,$10::jsonb)`,
    [settlementId, tenantId, sessionId, rev.id, correlationId, requestFingerprint, rev.grandTotal, tendered, actorId, JSON.stringify({ settlementId, billNumber: rev.billNumber, invoiceCount: invoices.length })]
  );

  const payments = [];
  for (const en of normalizedEntries) {
    const payId = `pay-${randomUUID()}`;
    const payData = {
      id: payId, tenantId, sessionId,
      invoiceId: invoices.length === 1 ? invoices[0].id : null,
      invoiceNumber: invoices.map(i => i.invoiceNumber).join(" + "),
      billNumber: rev.billNumber, settlementId, correlationId,
      amount: en.amount, paymentMethod: en.paymentMethod, referenceNo: en.referenceNo,
      receivedBy: actorId, receivedByName: actorName, status: "SETTLED"
    };
    payments.push(payData);
  }

  const allocations = allocatePaymentsToInvoices(payments, invoices);
  for (const payData of payments) {
    const payAllocs = allocations.filter(a => a.paymentId === payData.id);
    const enrichedPay = { ...payData, allocations: payAllocs };
    await client.query(
      `INSERT INTO anchor_local_payments
       (id, tenant_id, session_id, invoice_id, bill_number, invoice_number, settlement_id, correlation_id, amount, payment_method, reference_no, status, received_by, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SETTLED',$12,$13::jsonb)`,
      [payData.id, tenantId, sessionId, payData.invoiceId, rev.billNumber, payData.invoiceNumber, settlementId, correlationId, payData.amount, payData.paymentMethod, payData.referenceNo, actorId, JSON.stringify(enrichedPay)]
    );
  }

  for (const alloc of allocations) {
    await client.query(
      `INSERT INTO anchor_local_payment_allocations
       (id, tenant_id, settlement_id, payment_id, invoice_id, bill_class, allocated_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [alloc.id, tenantId, settlementId, alloc.paymentId, alloc.invoiceId, alloc.billClass, alloc.allocatedAmount]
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
    "UPDATE anchor_local_bill_revisions SET invoice_status='ISSUED', payment_status='PAID', updated_at=NOW() WHERE id=$1",
    [rev.id]
  );
  const nextSessionStatus = closeSession ? "CLOSED" : "PAYMENT_RECEIVED";
  const sessUpdRes = await client.query(
    `UPDATE anchor_local_table_sessions
     SET status=$1, bill_status='PAID',
         closed_at=CASE WHEN $1='CLOSED' AND closed_at IS NULL THEN NOW() ELSE closed_at END,
         updated_at=NOW()
     WHERE id=$2 AND tenant_id=$3
     RETURNING id, status, bill_status, closed_at`,
    [nextSessionStatus, sessionId, tenantId]
  );
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details) VALUES ($1,$2,'SESSION_SETTLED','table_session',$3,$4,$5::jsonb)",
    [tenantId, actorId, sessionId, correlationId, JSON.stringify({ settlementId, grandTotal: rev.grandTotal, invoiceCount: invoices.length, allocationCount: allocations.length, closed: Boolean(closeSession) })]
  );
  return { replayed: false, billRevision: rev, invoices, payments, allocations, settlementId, postedRegisterId, session: sessUpdRes.rows?.[0] || null };
}

/**
 * Records a controlled settlement reversal while preserving original payment-to-invoice
 * allocation rows intact for auditability.
 */
export async function reverseSettlement(client, { tenantId, actorId, settlementId, reason = "CASHIER_REVERSAL" }) {
  const sRes = await client.query(
    "SELECT id, session_id, grand_total, status FROM anchor_local_settlements WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
    [tenantId, settlementId]
  );
  if (!sRes.rowCount) { const e = new Error("SETTLEMENT_NOT_FOUND"); e.status = 404; throw e; }
  const sRow = sRes.rows[0];
  if (sRow.status === "REVERSED") { const e = new Error("SETTLEMENT_ALREADY_REVERSED"); e.status = 409; throw e; }

  await client.query(
    "UPDATE anchor_local_settlements SET status='REVERSED', data=data || $1::jsonb WHERE id=$2 AND tenant_id=$3",
    [JSON.stringify({ reversedBy: actorId, reversedReason: reason, reversedAt: new Date().toISOString() }), settlementId, tenantId]
  );
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,'SETTLEMENT_REVERSED','settlement',$3,$4::jsonb)",
    [tenantId, actorId, settlementId, JSON.stringify({ sessionId: sRow.session_id, reason, grandTotal: sRow.grand_total })]
  );
  return { ok: true, settlementId, status: "REVERSED" };
}
