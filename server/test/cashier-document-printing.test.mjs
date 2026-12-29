import test from "node:test";
import assert from "node:assert/strict";
import { formatCashierDocumentEscPos, enqueueCashierDocumentPrintJob } from "../src/services/printService.mjs";

test("cashier document formatter uses native ESC/POS and wraps long text at both paper widths", () => {
  for (const paperWidthMm of [58, 80]) {
    const cols = paperWidthMm === 58 ? 32 : 48;
    const raw = Buffer.from(formatCashierDocumentEscPos({
      documents: [{ lines: ["ANCHOR RESTAURANT", "CUSTOMER SETTLEMENT COPY", "ITEM DESCRIPTION  QTY  RATE  AMOUNT", "A very long food item description that must wrap instead of being clipped", "TOTAL PAYABLE: Rs. 12345.00"] }]
    }, { paperWidthMm }), "base64").toString("ascii");
    assert.ok(raw.includes("ANCHOR RESTAURANT"));
    assert.ok(raw.includes("CUSTOMER SETTLEMENT COPY"));
    assert.ok(raw.includes("TOTAL PAYABLE"));
    assert.ok(raw.includes("-".repeat(cols)));
    assert.ok(raw.includes("instead of being"));
  }
});

test("cashier document formatter rejects empty documents", () => {
  assert.throws(() => formatCashierDocumentEscPos({ documents: [{ lines: [] }] }), /CASHIER_DOCUMENT_EMPTY/);
});

test("cashier document enqueue uses configured CASHIER printer and settlement agent delivery path", async () => {
  const calls = [];
  const client = { query: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("SELECT * FROM anchor_local_printers")) return { rowCount: 1, rows: [
      { id: "printer-1", transport: "WINDOWS_SPOOLER", agent_id: "cashier-pc", paper_width_mm: 80, copies: 1, target: "Cashier" }
    ] };
    if (sql.includes("INSERT INTO anchor_local_print_jobs")) return { rowCount: 1, rows: [
      { id: "pjob_test", printer_id: "printer-1", station: "CASHIER", document_type: "BILL", reference_id: "request-test-003", status: "QUEUED" }
    ] };
    throw new Error("Unexpected SQL: " + sql);
  } };
  const result = await enqueueCashierDocumentPrintJob(client, {
    tenantId: "tenant-test", requestId: "request-test-003",
    document: { documents: [{ lines: ["ANCHOR", "CUSTOMER COPY", "TOTAL PAYABLE: Rs. 100.00"] }] },
    onlineAgents: new Set(["cashier-pc"])
  });
  assert.equal(result.fallbackToBrowser, false);
  assert.equal(result.jobs.length, 1);
  assert.match(calls[1].params[4], /^CASHIER_DOC:request-test-003:printer-1$/);
  assert.ok(calls[1].params[6]);
});

test("cashier document falls back only when no Windows agent is available", async () => {
  const client = { query: async () => ({ rowCount: 1, rows: [
    { id: "printer-1", transport: "WINDOWS_SPOOLER", agent_id: "offline-pc", paper_width_mm: 80, copies: 1 }
  ] }) };
  const result = await enqueueCashierDocumentPrintJob(client, {
    tenantId: "tenant-test", requestId: "request-test-004",
    document: { documents: [{ lines: ["ANCHOR", "COPY"] }] }, onlineAgents: new Set()
  });
  assert.equal(result.fallbackToBrowser, true);
  assert.equal(result.reason, "CASHIER_PRINT_AGENT_OFFLINE");
});
