import { randomUUID } from "node:crypto";
import net from "node:net";

const ESC = 0x1b;
const GS = 0x1d;

function escInit() { return Buffer.from([ESC, 0x40]); }
function escAlign(n) { return Buffer.from([ESC, 0x61, n]); } // 0=left,1=center,2=right
function escBold(on) { return Buffer.from([ESC, 0x45, on ? 1 : 0]); }
function escDoubleSize(on) { return Buffer.from([GS, 0x21, on ? 0x11 : 0x00]); }
function escCut() { return Buffer.from([ESC, 0x64, 0x04, GS, 0x56, 0x42, 0x00]); }
function lineBuf(text = "") { return Buffer.from(`${String(text)}\n`, "ascii"); }

export function formatTicketEscPos(ticket, { paperWidthMm = 80, copies = 1, reprint = false, order = {} } = {}) {
  const cols = paperWidthMm === 58 ? 32 : 48;
  const sep = "-".repeat(cols);
  const station = String(ticket.destination || ticket.station || "KITCHEN").toUpperCase() === "BAR" ? "BAR" : "KITCHEN";
  const docLabel = station === "BAR" ? "BAR BOT" : "KITCHEN KOT";
  const tableCode = ticket.tableCode || order.tableCode || "N/A";
  const orderNumber = ticket.orderNumber || order.orderNumber || ticket.orderId || "";
  const waiterName = ticket.waiterName || order.waiterName || order.createdBy || "Staff";
  const items = Array.isArray(ticket.items) ? ticket.items : [];
  const timeStr = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });

  const parts = [];
  const count = Math.max(1, Math.min(5, parseInt(copies, 10) || 1));

  for (let c = 0; c < count; c++) {
    parts.push(
      escInit(),
      escAlign(1),
      escBold(true),
      escDoubleSize(true),
      lineBuf(docLabel),
      escDoubleSize(false)
    );
    if (reprint) parts.push(lineBuf("*** REPRINT ***"));
    parts.push(
      escBold(false),
      escAlign(0),
      lineBuf(sep),
      escBold(true),
      lineBuf(`Table : ${tableCode}`),
      escBold(false),
      lineBuf(`Order : ${orderNumber}`),
      lineBuf(`Waiter: ${waiterName}`),
      lineBuf(`Time  : ${timeStr}`),
      lineBuf(sep)
    );

    for (const item of items) {
      const qty = Number(item.quantity ?? item.qty ?? 1);
      const name = String(item.itemName || item.name || item.itemCode || "Item");
      parts.push(escBold(true), lineBuf(`${qty}x ${name}`), escBold(false));
      const notes = String(item.notes || "").trim();
      if (notes) parts.push(lineBuf(`   Note: ${notes}`));
    }

    parts.push(lineBuf(sep), escCut());
  }

  return Buffer.concat(parts).toString("base64");
}

export function formatTestSlipEscPos(printer) {
  const cols = printer.paper_width_mm === 58 ? 32 : 48;
  const sep = "-".repeat(cols);
  const buf = Buffer.concat([
    escInit(),
    escAlign(1),
    escBold(true),
    escDoubleSize(true),
    lineBuf("ANCHOR LAN"),
    escDoubleSize(false),
    lineBuf("PRINTER TEST SLIP"),
    escBold(false),
    escAlign(0),
    lineBuf(sep),
    lineBuf(`Name     : ${printer.name}`),
    lineBuf(`Station  : ${printer.station}`),
    lineBuf(`Transport: ${printer.transport}`),
    lineBuf(`Target   : ${printer.target}`),
    lineBuf(`Agent PC : ${printer.agent_id || "(any)"}`),
    lineBuf(`Width    : ${printer.paper_width_mm}mm`),
    lineBuf(`Time     : ${new Date().toISOString()}`),
    lineBuf(sep),
    lineBuf("Status: READY FOR SILENT KOT/BOT"),
    escCut()
  ]);
  return buf.toString("base64");
}

export async function enqueueTicketPrintJobs(client, { tenantId, order = {}, tickets = [], reprint = false } = {}) {
  if (!Array.isArray(tickets) || tickets.length === 0) return [];
  const printersRes = await client.query(
    `SELECT * FROM anchor_local_printers WHERE tenant_id=$1 AND enabled=TRUE ${reprint ? "" : "AND auto_print=TRUE"}`,
    [tenantId]
  );
  if (!printersRes.rowCount) return [];

  const created = [];
  for (const ticket of tickets) {
    const station = String(ticket.destination || ticket.station || (ticket.ticketType === "BOT" ? "BAR" : "KITCHEN")).toUpperCase() === "BAR"
      ? "BAR"
      : "KITCHEN";
    const docType = station === "BAR" ? "BOT" : "KOT";
    const matchingPrinters = printersRes.rows.filter(p => p.station === station);
    const ticketId = String(ticket.ticketId || ticket.id || order.id || randomUUID());

    for (const printer of matchingPrinters) {
      const idempotencyKey = reprint
        ? `${ticketId}:${printer.id}:REPRINT:${randomUUID().slice(0, 8)}`
        : `${order.id || ticketId}:${station}:${printer.id}:INITIAL`;
      const escposBase64 = formatTicketEscPos(ticket, {
        paperWidthMm: printer.paper_width_mm,
        copies: printer.copies,
        reprint,
        order
      });
      const jobId = `pjob_${randomUUID().slice(0, 12)}`;
      const ins = await client.query(
        `INSERT INTO anchor_local_print_jobs
         (id, tenant_id, printer_id, station, document_type, reference_id, idempotency_key, payload, escpos_base64, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'QUEUED')
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
         RETURNING id, printer_id, station, document_type, reference_id, status`,
        [
          jobId, tenantId, printer.id, station, docType, ticketId, idempotencyKey,
          JSON.stringify({ orderId: order.id || ticket.orderId || null, tableCode: ticket.tableCode || order.tableCode || null }),
          escposBase64
        ]
      );
      if (ins.rowCount) created.push(ins.rows[0]);
    }
  }
  return created;
}

export function sendRawTcp9100(target, rawBuffer, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const [host, portStr] = String(target || "").split(":");
    const port = parseInt(portStr || "9100", 10) || 9100;
    if (!host) return reject(new Error("INVALID_PRINTER_HOST"));
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      socket.end(rawBuffer, () => resolve({ ok: true }));
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error(`TCP_TIMEOUT:${host}:${port}`));
    });
    socket.once("error", (err) => reject(err));
  });
}

export function formatReceiptEscPos(receipt = {}, { paperWidthMm = 80, copies = 1 } = {}) {
  const cols = paperWidthMm === 58 ? 32 : 48;
  const sep = "-".repeat(cols);
  const fmtMoney = (n) => (Number(n) || 0).toFixed(2);
  const parts = [];
  const count = Math.max(1, Math.min(5, parseInt(copies, 10) || 1));

  const beforeRound = Number(receipt.billTotalBeforeRounding ?? receipt.grandTotal ?? 0);
  const roundOff = Number(receipt.roundOffAmount ?? 0);
  const payable = Number(receipt.grandTotalPayable ?? beforeRound + roundOff);

  for (let c = 0; c < count; c++) {
    parts.push(
      escInit(),
      escAlign(1),
      escBold(true),
      lineBuf(receipt.restaurantName || "ANCHOR RESTAURANTOS"),
      escBold(false),
      lineBuf(receipt.title || "CUSTOMER RECEIPT"),
      escAlign(0),
      lineBuf(sep),
      lineBuf(`Bill  : ${receipt.billNumber || "-"}`),
      lineBuf(`Inv   : ${receipt.invoiceNumber || "-"}`),
      lineBuf(`Table : ${receipt.tableCode || "-"}`),
      lineBuf(sep)
    );
    for (const it of (Array.isArray(receipt.items) ? receipt.items : [])) {
      const qty = Number(it.quantity ?? 1);
      const amt = fmtMoney(it.lineTotal ?? (qty * (Number(it.price ?? it.unitPrice) || 0)));
      parts.push(lineBuf(`${qty}x ${String(it.name || it.itemName || "Item").slice(0, 26)}  Rs.${amt}`));
    }
    parts.push(
      lineBuf(sep),
      lineBuf(`Bill Total       : Rs.${fmtMoney(beforeRound)}`),
      lineBuf(`Round Off (+)    : Rs.${fmtMoney(roundOff)}`),
      escBold(true),
      lineBuf(`TOTAL PAYABLE    : Rs.${fmtMoney(payable)}`),
      escBold(false),
      lineBuf(sep)
    );
    for (const p of (Array.isArray(receipt.payments) ? receipt.payments : [])) {
      parts.push(lineBuf(`Paid (${p.paymentMethod}) : Rs.${fmtMoney(p.amount)}`));
    }
    parts.push(lineBuf(sep), escCut());
  }
  return Buffer.concat(parts).toString("base64");
}
