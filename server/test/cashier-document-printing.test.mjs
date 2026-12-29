import test from "node:test";
import assert from "node:assert/strict";
import { formatCashierRasterEscPos, enqueueCashierDocumentPrintJob, isCashierPrinterEligible } from "../src/services/printService.mjs";

test("cashier raster formatter emits ESC/POS raster data at 58mm and 80mm widths", () => {
  for (const width of [384, 576]) {
    const rowBytes = width / 8;
    const raster = { width, height: 2, bitmapBase64: Buffer.alloc(rowBytes * 2, 0xAA).toString("base64") };
    const raw = Buffer.from(formatCashierRasterEscPos({ paperWidthMm: width === 384 ? 58 : 80, documents: [raster] }), "base64");
    assert.ok(raw.includes(Buffer.from([0x1b, 0x40])));
    assert.ok(raw.includes(Buffer.from([0x1d, 0x76, 0x30, 0x00, rowBytes, 0x00, 0x02, 0x00])));
    assert.ok(raw.includes(Buffer.alloc(rowBytes * 2, 0xAA)));
  }
});

test("cashier raster formatter preserves separate mixed invoice documents", () => {
  const one = { width: 384, height: 1, bitmapBase64: Buffer.alloc(48, 0x11).toString("base64") };
  const two = { width: 384, height: 1, bitmapBase64: Buffer.alloc(48, 0x22).toString("base64") };
  const raw = Buffer.from(formatCashierRasterEscPos({ paperWidthMm: 58, documents: [one, two] }), "base64");
  assert.ok(raw.indexOf(Buffer.alloc(48, 0x11)) < raw.indexOf(Buffer.alloc(48, 0x22)));
  assert.equal((raw.toString("hex").match(/1d7630/g) || []).length, 2);
});

test("cashier raster formatter rejects malformed raster dimensions and byte lengths", () => {
  assert.throws(() => formatCashierRasterEscPos({ width: 500, height: 1, bitmapBase64: "" }), /INVALID_CASHIER_RASTER_DIMENSIONS/);
  assert.throws(() => formatCashierRasterEscPos({ width: 384, height: 1, bitmapBase64: "" }), /INVALID_CASHIER_RASTER_LENGTH/);
});

test("cashier document enqueue falls back when no eligible cashier printer exists", async () => {
  const noPrinter = await enqueueCashierDocumentPrintJob({ query: async () => ({ rowCount: 0, rows: [] }) }, {
    tenantId: "tenant-test", requestId: "request-test-001"
  });
  assert.equal(noPrinter.fallbackToBrowser, true);
  assert.equal(noPrinter.reason, "NO_CASHIER_PRINTER_CONFIGURED");
  const offline = await enqueueCashierDocumentPrintJob({ query: async () => ({
    rowCount: 1, rows: [{ id: "printer-1", transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc", paper_width_mm: 80, copies: 1 }]
  }) }, { tenantId: "tenant-test", requestId: "request-test-002", raster: { paperWidthMm: 80, documents: [] }, onlineAgents: new Set() });
  assert.equal(offline.fallbackToBrowser, true);
  assert.equal(offline.reason, "CASHIER_PRINT_AGENT_OFFLINE");
});

test("cashier raster enqueue uses stable idempotency and the configured paper width", async () => {
  const calls = [];
  const rowBytes = 72;
  const raster = { paperWidthMm: 80, documents: [{ width: 576, height: 1, bitmapBase64: Buffer.alloc(rowBytes).toString("base64") }] };
  const client = { query: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("SELECT * FROM anchor_local_printers")) return { rowCount: 1, rows: [
      { id: "printer-1", transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc", paper_width_mm: 80, copies: 1 }
    ] };
    if (sql.includes("INSERT INTO anchor_local_print_jobs")) return { rowCount: 1, rows: [
      { id: "pjob_test", printer_id: "printer-1", station: "CASHIER", document_type: "BILL", reference_id: "request-test-003", status: "QUEUED" }
    ] };
    throw new Error("Unexpected SQL: " + sql);
  } };
  const result = await enqueueCashierDocumentPrintJob(client, {
    tenantId: "tenant-test", requestId: "request-test-003", title: "Invoice", raster,
    onlineAgents: new Set(["cashier-pc"])
  });
  assert.equal(result.fallbackToBrowser, false);
  assert.equal(result.jobs.length, 1);
  assert.match(calls[1].params[4], /^CASHIER_DOC:request-test-003:printer-1$/);
  assert.ok(calls[1].params[6]);
  await assert.rejects(() => enqueueCashierDocumentPrintJob(client, { tenantId: 'tenant-test', requestId: 'request-test-004', raster: { ...raster, paperWidthMm: 58 }, onlineAgents: new Set(['cashier-pc']) }), /CASHIER_RASTER_PAPER_WIDTH_MISMATCH/);
});

test("cashier printer eligibility is consistent across readiness and enqueue paths", () => {
  const online = new Set(["cashier-pc"]);
  assert.equal(isCashierPrinterEligible({ transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc" }, online), true);
  assert.equal(isCashierPrinterEligible({ transport: "WINDOWS_SPOOLER", agent_id: " CASHIER-PC " }, online), true);
  assert.equal(isCashierPrinterEligible({ transport: "WINDOWS_SPOOLER", agent_id: "other-pc" }, online), false);
  assert.equal(isCashierPrinterEligible({ transport: "WINDOWS_SPOOLER", agent_id: null }, online), true);
  assert.equal(isCashierPrinterEligible({ transport: "WINDOWS_SPOOLER", agent_id: null }, new Set()), false);
  assert.equal(isCashierPrinterEligible({ transport: "RAW_TCP_9100" }, new Set()), true);
  assert.equal(isCashierPrinterEligible({ transport: "UNKNOWN" }, online), false);
});

test("cashier readiness can select a later eligible printer instead of failing on the first row", () => {
  const online = new Set(["cashier-pc"]);
  const printers = [
    { id: "stale", transport: "WINDOWS_SPOOLER", agent_id: "offline-pc" },
    { id: "ready", transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc" }
  ];
  assert.equal(printers.find(p => isCashierPrinterEligible(p, online))?.id, "ready");
});
