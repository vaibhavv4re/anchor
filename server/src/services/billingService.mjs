/**
 * Anchor LAN — Server-Authoritative Billing, Split Fiscal Invoices & Immutable Payments
 * Directly reuses taxConfigurationModel.computeBillTax() and invoiceModel.calculateSplitInvoiceTotals().
 */
import { randomUUID } from "node:crypto";
import { taxConfigurationModel } from "../../../businessos/platform/accounting/taxConfigurationModel.js";
import { calculateSplitInvoiceTotals } from "../../../businessos/platform/billing/invoiceModel.js";

const roundMoney = v => Math.round((Number(v) || 0) * 100) / 100;

export function getCurrentFinancialYear(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth(); // 0-indexed: 3 = April
  const startYear = m >= 3 ? y : y - 1;
  return `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;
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

export async function settleSessionAndIssueInvoices(client, {
  tenantId, actorId, actorName = "Cashier", sessionId, entries = [],
  discountRecords = [], includeServiceCharge = true, correlationId
}) {
  // Idempotency check
  const existingInv = await client.query(
    "SELECT id, invoice_number, bill_class, grand_total, data FROM anchor_local_invoices WHERE tenant_id=$1 AND correlation_id=$2 ORDER BY bill_class",
    [tenantId, correlationId]
  );
  if (existingInv.rowCount > 0) {
    const existingPay = await client.query(
      "SELECT id, payment_method, amount, reference_no FROM anchor_local_payments WHERE tenant_id=$1 AND correlation_id=$2",
      [tenantId, correlationId]
    );
    return { replayed: true, invoices: existingInv.rows.map(r => r.data), payments: existingPay.rows };
  }

  const sessRes = await client.query(
    "SELECT id, table_code, status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
    [sessionId, tenantId]
  );
  if (!sessRes.rowCount) { const e = new Error("SESSION_NOT_FOUND"); e.status = 404; throw e; }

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
  const payments = [];
  for (const en of normalizedEntries) {
    const payId = `pay-${randomUUID()}`;
    const payData = {
      id: payId, tenantId, sessionId, invoiceId: invoices[0].id,
      invoiceNumber: invoices.map(i => i.invoiceNumber).join(" + "),
      billNumber: rev.billNumber, settlementId, correlationId,
      amount: en.amount, paymentMethod: en.paymentMethod, referenceNo: en.referenceNo,
      receivedBy: actorId, receivedByName: actorName, status: "SETTLED"
    };
    await client.query(
      `INSERT INTO anchor_local_payments
       (id, tenant_id, session_id, invoice_id, bill_number, invoice_number, settlement_id, correlation_id, amount, payment_method, reference_no, status, received_by, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SETTLED',$12,$13::jsonb)`,
      [payId, tenantId, sessionId, invoices[0].id, rev.billNumber, payData.invoiceNumber, settlementId, correlationId, en.amount, en.paymentMethod, en.referenceNo, actorId, JSON.stringify(payData)]
    );
    payments.push(payData);
  }

  await client.query(
    "UPDATE anchor_local_bill_revisions SET invoice_status='ISSUED', payment_status='PAID', updated_at=NOW() WHERE id=$1",
    [rev.id]
  );
  await client.query(
    "UPDATE anchor_local_table_sessions SET status='PAYMENT_RECEIVED', bill_status='PAID', updated_at=NOW() WHERE id=$1",
    [sessionId]
  );
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, correlation_id, details) VALUES ($1,$2,'SESSION_SETTLED','table_session',$3,$4,$5::jsonb)",
    [tenantId, actorId, sessionId, correlationId, JSON.stringify({ settlementId, grandTotal: rev.grandTotal, invoiceCount: invoices.length })]
  );
  return { replayed: false, billRevision: rev, invoices, payments, settlementId };
}
