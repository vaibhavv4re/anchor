import test from "node:test";
import assert from "node:assert/strict";
import { formatTicketEscPos, formatTestSlipEscPos, enqueueTicketPrintJobs } from "../src/services/printService.mjs";

test("formatTicketEscPos builds 80mm ESC/POS bytes with station header, items, notes, and cut", () => {
  const b64 = formatTicketEscPos(
    {
      ticketId: "kot-1",
      destination: "KITCHEN",
      tableCode: "D-07",
      orderNumber: "ORD-101",
      waiterName: "Asha",
      items: [{ itemName: "Paneer Tikka", quantity: 2, notes: "Extra spicy" }]
    },
    { paperWidthMm: 80, copies: 1 }
  );
  const raw = Buffer.from(b64, "base64");
  const text = raw.toString("ascii");
  assert.ok(text.includes("KITCHEN KOT"));
  assert.ok(text.includes("Table : D-07"));
  assert.ok(text.includes("2x Paneer Tikka"));
  assert.ok(text.includes("Note: Extra spicy"));
  assert.equal(raw[0], 0x1b);
  assert.equal(raw[1], 0x40);
  // Ends with GS V 66 0 partial cut
  assert.deepEqual([...raw.slice(-4)], [0x1d, 0x56, 0x42, 0x00]);
});

test("formatTestSlipEscPos includes printer metadata and ESC/POS cut", () => {
  const b64 = formatTestSlipEscPos({
    name: "Bar Thermal",
    station: "BAR",
    transport: "WINDOWS_SPOOLER",
    target: "TVS_BAR",
    agent_id: "BAR-PC",
    paper_width_mm: 80
  });
  const text = Buffer.from(b64, "base64").toString("ascii");
  assert.ok(text.includes("PRINTER TEST SLIP"));
  assert.ok(text.includes("Bar Thermal"));
  assert.ok(text.includes("TVS_BAR"));
});

test("enqueueTicketPrintJobs routes KOT/BOT to matching enabled printers idempotently", async () => {
  const insertedKeys = new Set();
  const mockClient = {
    async query(sql, params) {
      if (sql.includes("FROM anchor_local_printers")) {
        return {
          rowCount: 2,
          rows: [
            { id: "prt-k", station: "KITCHEN", paper_width_mm: 80, copies: 1 },
            { id: "prt-b", station: "BAR", paper_width_mm: 80, copies: 1 }
          ]
        };
      }
      if (sql.includes("INSERT INTO anchor_local_print_jobs")) {
        const key = params[6];
        if (insertedKeys.has(key)) return { rowCount: 0, rows: [] };
        insertedKeys.add(key);
        return { rowCount: 1, rows: [{ id: params[0], printer_id: params[2], station: params[3], document_type: params[4], status: "QUEUED" }] };
      }
      return { rowCount: 0, rows: [] };
    }
  };

  const first = await enqueueTicketPrintJobs(mockClient, {
    tenantId: "t1",
    order: { id: "ord-1", tableCode: "D-01", orderNumber: "ORD-1" },
    tickets: [
      { id: "kot-1", station: "KITCHEN", items: [{ itemName: "Dal", quantity: 1 }] },
      { id: "bot-1", station: "BAR", items: [{ itemName: "Beer", quantity: 2 }] }
    ]
  });
  assert.equal(first.length, 2);
  assert.equal(first[0].document_type, "KOT");
  assert.equal(first[1].document_type, "BOT");

  // Duplicate initial enqueue with same ticketId + station + printer is ignored
  const duplicate = await enqueueTicketPrintJobs(mockClient, {
    tenantId: "t1",
    order: { id: "ord-1", tableCode: "D-01", orderNumber: "ORD-1" },
    tickets: [{ id: "kot-1", station: "KITCHEN", items: [{ itemName: "Dal", quantity: 1 }] }]
  });
  assert.equal(duplicate.length, 0);

  // Adding a new ticket kot-2 to the same order and station IS enqueued
  const addition = await enqueueTicketPrintJobs(mockClient, {
    tenantId: "t1",
    order: { id: "ord-1", tableCode: "D-01", orderNumber: "ORD-1" },
    tickets: [{ id: "kot-2", station: "KITCHEN", items: [{ itemName: "Roti", quantity: 2 }] }]
  });
  assert.equal(addition.length, 1);
  assert.equal(addition[0].document_type, "KOT");
});

test("formatTicketEscPos prints ticket-level and item-level notes prominently in KOT and BOT", () => {
  const b64 = formatTicketEscPos(
    {
      ticketId: "bot-1",
      destination: "BAR",
      tableCode: "B-01",
      orderNumber: "ORD-99",
      waiterName: "Captain 1",
      notes: "Serve chilled",
      items: [{ itemName: "Whisky Sour", quantity: 2, notes: "Less Sugar, Extra Lime" }]
    },
    { paperWidthMm: 80, copies: 1, order: { orderNumber: "ORD-99", tableCode: "B-01", waiterName: "Captain 1", notes: "Serve chilled" } }
  );
  const text = Buffer.from(b64, "base64").toString("ascii");
  assert.ok(text.includes("BAR BOT"));
  assert.ok(text.includes("Order Note: Serve chilled"));
  assert.ok(text.includes("Note: Less Sugar, Extra Lime"));
});
