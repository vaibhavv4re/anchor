import test from "node:test";
import assert from "node:assert/strict";
import { calculateCeilingRoundOff as utilRoundOff } from "../../businessos/platform/billing/billReportingUtils.js";
import { calculateCeilingRoundOff as serverRoundOff } from "../src/services/billingService.mjs";
import { CashierWorkspaceView } from "../../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js";
import { TaxInvoicePrintModal } from "../../restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js";

test("D-02: server and client share identical calculateCeilingRoundOff implementation", () => {
  assert.strictEqual(utilRoundOff, serverRoundOff);
  assert.deepEqual(utilRoundOff(851.25), { billTotalBeforeRounding: 851.25, roundOffAmount: 0.75, grandTotalPayable: 852 });
  assert.deepEqual(utilRoundOff(851.01), { billTotalBeforeRounding: 851.01, roundOffAmount: 0.99, grandTotalPayable: 852 });
  assert.deepEqual(utilRoundOff(852.00), { billTotalBeforeRounding: 852, roundOffAmount: 0, grandTotalPayable: 852 });
});

test("D-02: CashierWorkspaceView._renderFiscalBillView displays Bill Total, Round Off, and Grand Total Payable", () => {
  const view = new CashierWorkspaceView();
  const html = view._renderFiscalBillView({
    items: [{ name: "Pasta", quantity: 1, price: 810.71, lineTotal: 810.71 }],
    fiscalSections: [{
      section: "FOOD",
      label: "Food",
      items: [{ name: "Pasta", quantity: 1, price: 810.71, lineTotal: 810.71 }],
      subtotal: 810.71,
      discounts: 0,
      taxableAmount: 810.71,
      taxLines: [{ type: "CGST", rate: 2.5, amount: 20.27 }, { type: "SGST", rate: 2.5, amount: 20.27 }],
      charges: [],
      sectionTotal: 851.25
    }],
    grossSales: 810.71,
    taxableAmount: 810.71,
    grandTotal: 851.25
  });
  assert.match(html, /Bill Total \(Before Rounding\)/);
  assert.match(html, /₹851\.25/);
  assert.match(html, /Round Off \(Ceiling\)/);
  assert.match(html, /\+₹0\.75/);
  assert.match(html, /GRAND TOTAL PAYABLE/);
  assert.match(html, /₹852\.00/);
});

test("D-02: TaxInvoicePrintModal._buildDoc displays BILL TOTAL, ROUND OFF, and TOTAL PAYABLE consistently", () => {
  const modal = new TaxInvoicePrintModal({ sessionId: "sess_d2", provisional: false });
  const html = modal._buildDoc({
    name: "Anchor Bistro",
    gstin: "27TEST",
    address: "Pune",
    phone: "9999999999",
    title: "TAX INVOICE",
    invoiceNo: "INV/26-27/0001",
    isDraft: false,
    tableNo: 1,
    tableCode: "T-01",
    waiterName: "Waiter 1",
    isPaid: true,
    sections: [],
    items: [{ name: "Pasta", quantity: 1, price: 810.71, lineTotal: 810.71 }],
    grossSales: 810.71,
    discountsTotal: 0,
    discountRecords: [],
    taxableAmount: 810.71,
    taxLines: [{ type: "CGST", rate: 2.5, amount: 20.27 }, { type: "SGST", rate: 2.5, amount: 20.27 }],
    charges: [],
    serviceCharge: 0,
    serviceChargePercent: 0,
    docTotal: 851.25
  });
  assert.match(html, /BILL TOTAL:/);
  assert.match(html, /₹851\.25/);
  assert.match(html, /ROUND OFF:/);
  assert.match(html, /\+₹0\.75/);
  assert.match(html, /TOTAL PAYABLE:/);
  assert.match(html, /₹852\.00/);
});
