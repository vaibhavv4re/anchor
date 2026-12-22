import test from "node:test";
import assert from "node:assert/strict";
import { buildRetailReceiptHtml } from "../../restaurantos/frontend/capabilities/retail/ui/retailReceiptBuilder.js";

const TENANT = {
  tenantId: "t1",
  name: "Anchor Harbour Bar & Kitchen LLP",
  address: { line1: "2138 Anchor Farm House", city: "Palghar", state: "Maharashtra", pinCode: "401701" },
  phone: "+91 98200 12345",
  gstin: "27AAAAA0000A1Z5",
  fssaiLicenseNo: "11521001000123"
};

test("retailReceiptBuilder renders full Food/Bar-parity tax invoice with VAT, discount, round-off, payment, and licence info", () => {
  const html = buildRetailReceiptHtml({
    tenant: TENANT,
    barBilling: { separateExciseLicence: false, exciseLicenceNo: "FL-II/MH/9988" },
    invoice: {
      tenantId: "t1",
      invoiceNumber: "INV/26-27/1001R",
      retailSaleNumber: "RS-26-27-00001",
      settlementId: "SET-R-00001",
      cashierName: "Shanu",
      grossSales: 1000,
      discountsTotal: 50,
      taxableAmount: 950,
      taxLines: [{ type: "LIQUOR_VAT", rate: 10, amount: 95 }],
      grandTotal: 1045.4,
      items: [{ name: "Sula Shiraz (750 ml)", quantity: 2, price: 500, lineTotal: 1000 }],
      issuedAt: "2026-12-22T04:30:00.000Z"
    },
    sale: { customerName: "Rahul" },
    payment: { paymentMethod: "UPI", referenceNo: "UTR123456" }
  });

  assert.match(html, /Anchor Harbour Bar &amp; Kitchen LLP/);
  assert.match(html, /2138 Anchor Farm House, Palghar, Maharashtra, 401701/);
  assert.match(html, /GSTIN: 27AAAAA0000A1Z5/);
  assert.match(html, /EXCISE LIC: FL-II\/MH\/9988/);
  assert.match(html, /FSSAI: 11521001000123/);
  assert.match(html, /RETAIL TAX INVOICE · CUSTOMER COPY/);
  assert.match(html, /INV\/26-27\/1001R/);
  assert.match(html, /RS-26-27-00001/);
  assert.match(html, /SET-R-00001/);
  assert.match(html, /CASHIER: Shanu/);
  assert.match(html, /CUSTOMER: Rahul/);
  assert.match(html, /PAYMENT: UPI \(UTR123456\)/);
  assert.match(html, /ITEM DESCRIPTION/);
  assert.match(html, /RATE/);
  assert.match(html, /GROSS SUBTOTAL:.*₹1000\.00/s);
  assert.match(html, /LESS DISCOUNTS:.*-₹50\.00/s);
  assert.match(html, /NET TAXABLE VALUE:.*₹950\.00/s);
  assert.match(html, /LIQUOR VAT \(10%\):.*₹95\.00/s);
  assert.match(html, /ROUND OFF:.*\+₹0\.60/s);
  assert.match(html, /TOTAL PAYABLE:.*₹1046\.00/s);
  assert.ok(!html.includes("Invalid Date"));
});

test("retailReceiptBuilder falls back to scalar GST/VAT columns and handles CREDIT_NOTE without round-off", () => {
  const html = buildRetailReceiptHtml({
    tenant: TENANT,
    barBilling: { separateExciseLicence: true, tradeName: "Anchor Wine Shop", gstin: "27BBBBB1111B1Z9", exciseLicenceNo: "FL-II/555" },
    invoice: {
      documentType: "CREDIT_NOTE",
      invoiceNumber: "CN/26-27/1002R",
      taxableAmount: -200,
      cgstAmount: -18,
      sgstAmount: -18,
      grandTotal: -236,
      items: [{ name: "Wine Glass Set", quantity: 1, price: -200, lineTotal: -200 }]
    }
  });

  assert.match(html, /Anchor Wine Shop/);
  assert.match(html, /27BBBBB1111B1Z9/);
  assert.match(html, /CREDIT NOTE · CUSTOMER COPY/);
  assert.match(html, /CGST:.*₹-18\.00/s);
  assert.match(html, /SGST:.*₹-18\.00/s);
  assert.match(html, /TOTAL REFUND:.*₹-236\.00/s);
  assert.ok(!html.includes("ROUND OFF:"));
});
