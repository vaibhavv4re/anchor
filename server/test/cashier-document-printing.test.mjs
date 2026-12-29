import test from "node:test";
import assert from "node:assert/strict";
import { formatCashierDocumentEscPos, enqueueCashierDocumentPrintJob } from "../src/services/printService.mjs";

test("cashier document ESC/POS formatter wraps to paper width and sanitizes unsupported glyphs", () => {
  const raw = Buffer.from(formatCashierDocumentEscPos(["CUSTOMER COPY", "₹1,250.00", "A".repeat(60)], { paperWidthMm: 58 }), "base64");
  const output = raw.toString("ascii");
  assert.ok(raw.includes(Buffer.from([0x1b, 0x40])));
  assert.ok(output.includes("CUSTOMER COPY"));
  assert.ok(output.includes("Rs. 1,250.00"));
  assert.ok(!output.includes("₹"));
  assert.ok(output.includes("A".repeat(32)));
});

test("cashier document enqueue falls back only when no eligible cashier printer exists", async () => {
  const noPrinterClient = { query: async () => ({ rowCount: 0, rows: [] }) };
  const noPrinter = await enqueueCashierDocumentPrintJob(noPrinterClient, {
    tenantId: "tenant-test", requestId: "request-test-001", lines: ["CUSTOMER COPY"]
  });
  assert.equal(noPrinter.fallbackToBrowser, true);
  assert.equal(noPrinter.reason, "NO_CASHIER_PRINTER_CONFIGURED");

  const offlineClient = { query: async () => ({
    rowCount: 1,
    rows: [{ id: "printer-1", station: "CASHIER", enabled: true, transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc", paper_width_mm: 80, copies: 1 }]
  }) };
  const offline = await enqueueCashierDocumentPrintJob(offlineClient, {
    tenantId: "tenant-test", requestId: "request-test-002", lines: ["CUSTOMER COPY"], onlineAgents: new Set()
  });
  assert.equal(offline.fallbackToBrowser, true);
  assert.equal(offline.reason, "CASHIER_PRINT_AGENT_OFFLINE");
});

test("cashier document enqueue uses a stable idempotency key and one configured printer", async () => {
  const calls = [];
  const client = { query: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("SELECT * FROM anchor_local_printers")) return { rowCount: 2, rows: [
      { id: "printer-1", transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc", target: null, paper_width_mm: 80, copies: 1 },
      { id: "printer-2", transport: "RAW_TCP_9100", target: "192.168.1.20:9100", paper_width_mm: 58, copies: 1 }
    ] };
    if (sql.includes("INSERT INTO anchor_local_print_jobs")) return { rowCount: 1, rows: [
      { id: "pjob_test", printer_id: "printer-1", station: "CASHIER", document_type: "BILL", reference_id: "request-test-003", status: "QUEUED" }
    ] };
    throw new Error("Unexpected SQL: " + sql);
  } };
  const result = await enqueueCashierDocumentPrintJob(client, {
    tenantId: "tenant-test", requestId: "request-test-003", title: "Invoice", lines: ["Invoice", "Total Rs. 100"],
    onlineAgents: new Set(["cashier-pc"])
  });
  assert.equal(result.fallbackToBrowser, false);
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].printer_id, "printer-1");
  assert.match(calls[1].params[4], /^CASHIER_DOC:request-test-003:printer-1$/);
  assert.ok(calls[1].params[6]);
});
