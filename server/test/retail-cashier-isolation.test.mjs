import test from "node:test";
import assert from "node:assert/strict";
import { isRestaurantInvoice, isRestaurantPayment, CashierWorkspaceView } from "../../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js";
import { buildRetailReportCsv } from "../../restaurantos/frontend/capabilities/retail/ui/RetailReportsView.js";
import { offlineStore } from "../../businessos/platform/offline_store/offlineStore.js";

test("isRestaurantInvoice & isRestaurantPayment strictly exclude RETAIL records", () => {
  assert.equal(isRestaurantInvoice({ billClass: "FOOD", invoiceNumber: "INV/26-27/00001" }), true);
  assert.equal(isRestaurantInvoice({ billClass: "BAR", invoiceNumber: "BAR/26-27/00001" }), true);
  assert.equal(isRestaurantInvoice({ businessUnit: "RETAIL", invoiceNumber: "INV/26-27/1001" }), false);
  assert.equal(isRestaurantInvoice({ billClass: "RETAIL", invoiceNumber: "INV/26-27/00099" }), false);
  assert.equal(isRestaurantInvoice({ invoiceNumber: "INV/26-27/1001R" }), false);

  assert.equal(isRestaurantPayment({ paymentMethod: "CASH", invoiceNumber: "INV/26-27/00001" }), true);
  assert.equal(isRestaurantPayment({ businessUnit: "RETAIL", paymentMethod: "UPI", invoiceNumber: "INV/26-27/1001" }), false);
  assert.equal(isRestaurantPayment({ source: "RETAIL_SALE", paymentMethod: "CASH" }), false);
  assert.equal(isRestaurantPayment({ invoiceNumber: "INV/26-27/1001R", paymentMethod: "CARD" }), false);
});

test("CashierWorkspaceView.renderCashierReports excludes RETAIL invoices and payments", () => {
  const prevInvs = offlineStore.getCollection("invoices") || [];
  const prevPays = offlineStore.getCollection("payments") || [];
  const prevSess = offlineStore.getCollection("table_sessions") || [];
  const prevTenants = offlineStore.getCollection("tenants") || [];
  try {
    const nowIso = new Date().toISOString();
    offlineStore.setCollection("tenants", [{ tenantId: "t_iso", name: "Anchor" }]);
    offlineStore.setCollection("table_sessions", [{ id: "sess_food", tenantId: "t_iso", tableCode: "A-01", tableNumber: 1 }]);
    offlineStore.setCollection("invoices", [
      { id: "i_food", tenantId: "t_iso", sessionId: "sess_food", billNumber: "BILL-FOOD", invoiceNumber: "INV/26-27/00010", billClass: "FOOD", grandTotal: 500, grossSales: 500, issuedAt: nowIso },
      { id: "i_ret", tenantId: "t_iso", sessionId: "sess_ret", businessUnit: "RETAIL", billNumber: "RS-26-27-00001", invoiceNumber: "INV/26-27/1001R", grandTotal: 9999, grossSales: 9999, issuedAt: nowIso }
    ]);
    offlineStore.setCollection("payments", [
      { id: "p_food", tenantId: "t_iso", sessionId: "sess_food", paymentMethod: "CASH", amount: 500, receivedAt: nowIso },
      { id: "p_ret", tenantId: "t_iso", sessionId: "sess_ret", businessUnit: "RETAIL", source: "RETAIL_SALE", paymentMethod: "CASH", amount: 9999, receivedAt: nowIso }
    ]);
    const view = new CashierWorkspaceView();
    view.viewDateFilters.reports = { preset: "all", from: "", to: "" };
    const html = view.renderCashierReports();
    assert.ok(html.includes("INV/26-27/00010"));
    assert.ok(!html.includes("INV/26-27/1001R"), "Retail invoice must never appear in Cashier Reports");
    assert.ok(!html.includes("9999.00"), "Retail payment must never bleed into Cashier Reports totals");
  } finally {
    offlineStore.setCollection("invoices", prevInvs);
    offlineStore.setCollection("payments", prevPays);
    offlineStore.setCollection("table_sessions", prevSess);
    offlineStore.setCollection("tenants", prevTenants);
  }
});

test("buildRetailReportCsv produces valid escaped CSV with complimentary summary", () => {
  const csv = buildRetailReportCsv(
    [{ dateStr: "23/12/2026, 2:00 pm", saleNumber: "RS-26-27-00011", invoiceNumber: "INV/26-27/1001R", customerName: 'Walk-in "VIP"', gross: 1000, discount: 50, tax: 95, grandTotal: 1045, paymentDisplay: "COMPLIMENTARY (Owner / Partner)", status: "COMPLIMENTARY", cashierName: "Shanu" }],
    { rangeLabel: "2026-12-23", totals: { gross: 1000, discount: 50, tax: 95, grandTotal: 1045, compCount: 1, compTotal: 1045 } }
  );
  assert.match(csv, /Date & Time,Sale #,Invoice #/);
  assert.match(csv, /"23\/12\/2026, 2:00 pm"/);
  assert.match(csv, /"Walk-in ""VIP"""/);
  assert.match(csv, /SUMMARY,Range: 2026-12-23,Bills: 1/);
  assert.match(csv, /Complimentary: 1 \(Rs 1045\.00\)/);
});
