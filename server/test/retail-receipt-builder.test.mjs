import test from "node:test";
import assert from "node:assert/strict";
import { buildRetailReceiptHtml, resolveRetailRelatedRecords } from "../../restaurantos/frontend/capabilities/retail/ui/retailReceiptBuilder.js";
import { offlineStore } from "../../businessos/platform/offline_store/offlineStore.js";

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

test("retailReceiptBuilder shows split paymentSummary and complimentary reason", () => {
  const splitHtml = buildRetailReceiptHtml({
    tenant: TENANT,
    sale: { saleNumber: "RS-26-27-00010", paymentSummary: "CASH ₹600.00 + UPI ₹446.00", grandTotal: 1046, lines: [{ name: "Wine", qty: 1, price: 1046 }] }
  });
  assert.match(splitHtml, /PAYMENT: CASH ₹600\.00 \+ UPI ₹446\.00/);

  const compHtml = buildRetailReceiptHtml({
    tenant: TENANT,
    invoice: { invoiceNumber: "INV/26-27/1010R", settlementType: "COMPLIMENTARY", complimentaryReason: "Owner / Partner", taxableAmount: 500, grandTotal: 550, items: [{ name: "Beer", quantity: 1, price: 500, lineTotal: 500 }] }
  });
  assert.match(compHtml, /PAYMENT: COMPLIMENTARY \(OWNER \/ PARTNER\)/);
});

test("RetailPosView uses inline checkout with split payment and complimentary reason (no centered modal)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../../restaurantos/frontend/capabilities/retail/ui/RetailPosView.js", import.meta.url), "utf8");
  assert.ok(src.includes("id=\"retail-inline-checkout\""));
  assert.ok(src.includes("id=\"retail-split-toggle\""));
  assert.ok(src.includes("id=\"retail-comp-reason\""));
  assert.ok(!src.includes("position:fixed; inset:0;"), "Retail checkout must be inline, not a centered modal overlay");
});

test("retailSaleModel.checkout rejects complimentary sale without reason", async () => {
  const { retailSaleModel } = await import("../../businessos/platform/retail/retailSaleModel.js");
  await assert.rejects(
    () => retailSaleModel.checkout({ lines: [{ itemCode: "X", quantity: 1, price: 100 }] }, { settlementType: "COMPLIMENTARY", complimentaryReason: "" }),
    /COMPLIMENTARY_REASON_REQUIRED/
  );
});

test("retailReceiptBuilder groups duplicate lines and supports provisional customer copy", async () => {
  const html = buildRetailReceiptHtml({
    tenant: TENANT,
    provisional: true,
    sale: {
      invoiceNumber: "PENDING PAYMENT",
      customerName: "Walk-in",
      operatorName: "Shanu",
      occurredAt: "2026-12-23T08:00:00.000Z",
      lines: [
        { name: "Kingfisher Mild (500 ml)", quantity: 1, price: 200, lineTotal: 200 },
        { name: "Kingfisher Mild (500 ml)", quantity: 2, price: 200, lineTotal: 400 }
      ],
      totals: { grossSales: 600, discountsTotal: 0, taxableAmount: 600, taxLines: [{ type: "LIQUOR_VAT", rate: 10, amount: 60 }], grandTotal: 660 }
    }
  });
  assert.match(html, /PROVISIONAL CUSTOMER COPY/);
  assert.match(html, /STATUS: AWAITING PAYMENT/);
  assert.match(html, /Kingfisher Mild \(500 ml\)/);
  assert.match(html, />3<\/td>/);
  assert.match(html, />600\.00<\/td>/);
  assert.match(html, /LIQUOR VAT \(10%\):.*₹60\.00/s);

  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../../restaurantos/frontend/capabilities/retail/ui/RetailPosView.js", import.meta.url), "utf8");
  assert.ok(src.includes("id=\"retail-print-customer-copy\""));
});

test("resolveRetailRelatedRecords matches by correlationId and never grabs another sale's invoice on collided invoiceNumber", () => {
  const prevInvs = offlineStore.getCollection("invoices") || [];
  const prevPays = offlineStore.getCollection("payments") || [];
  try {
    offlineStore.setCollection("invoices", [
      { tenantId: "t1", invoiceNumber: "INV/26-27/1001R", correlationId: "CID-OLD", items: [{ name: "Black & White (90 ml)", quantity: 1, price: 350 }] }
    ]);
    offlineStore.setCollection("payments", [
      { tenantId: "t1", businessUnit: "RETAIL", invoiceNumber: "INV/26-27/1001R", correlationId: "CID-OLD", paymentMethod: "CASH", amount: 385 }
    ]);
    const sale = {
      tenantId: "t1",
      saleNumber: "RS-26-27-00011",
      invoiceNumber: "INV/26-27/1001R",
      correlationId: "RCID-NEW",
      settlementType: "COMPLIMENTARY",
      complimentaryReason: "Owner / Partner",
      lines: [{ name: "Blenders Pride (375 ml)", quantity: 4, price: 760, lineTotal: 3040 }],
      totals: { grossSales: 3040, totalTax: 304, grandTotal: 3344 }
    };
    const rel = resolveRetailRelatedRecords({ sale });
    assert.equal(rel.invoice, null, "Must not attach an unrelated invoice with a different correlationId");
    assert.equal(rel.payment, null, "Must not attach an unrelated payment with a different correlationId");
    const html = buildRetailReceiptHtml({ tenant: TENANT, sale: rel.sale, invoice: rel.invoice, payment: rel.payment });
    assert.match(html, /Blenders Pride \(375 ml\)/);
    assert.ok(!html.includes("Black &amp; White"));
    assert.match(html, /STATUS: COMPLIMENTARY/);
  } finally {
    offlineStore.setCollection("invoices", prevInvs);
    offlineStore.setCollection("payments", prevPays);
  }
});
