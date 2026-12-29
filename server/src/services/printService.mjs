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

/**
 * ASCII offer tag lines for a ticket item, derived from the order-time offer
 * snapshots pinned on the line. Lets Kitchen/Bar know the line is a promo
 * (e.g. BOGO: 2 qty served, 1 free) before it is prepared.
 */
function offerLinesForTicketItem(item = {}) {
  const rawSnaps = item.offerSnapshots || item.offer_snapshots
    || (item.offerSnapshot ? [item.offerSnapshot] : null)
    || (item.offer_snapshot ? [item.offer_snapshot] : null)
    || [];
  const snaps = (Array.isArray(rawSnaps) ? rawSnaps : [rawSnaps]).filter((s) => s && typeof s === "object");
  const label = String(
    item.offerLabel || item.offer_label
    || snaps.map((s) => s.label || s.offerName).filter(Boolean).join(" + ")
    || ""
  ).trim();
  if (!label) return [];
  const lines = [`   *** OFFER: ${label} ***`];
  const bogo = snaps.find((s) => String(s.offerType || s.type || "").toUpperCase() === "BOGO");
  if (bogo) {
    const buy = Number(bogo.buyQty) || 1;
    const free = Number(bogo.freeQty) || 1;
    const freeUnits = Number(bogo.freeUnits) || 0;
    lines.push(`   BOGO: Buy ${buy} Get ${free} FREE${freeUnits > 0 ? ` (${freeUnits} free)` : ""}`);
  }
  return lines;
}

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

    const ticketNotes = String(ticket.notes || order?.notes || "").trim();
    if (ticketNotes) {
      parts.push(escBold(true), lineBuf(`Order Note: ${ticketNotes}`), escBold(false), lineBuf(sep));
    }

    for (const item of items) {
      const qty = Number(item.quantity ?? item.qty ?? 1);
      const name = String(item.itemName || item.name || item.itemCode || "Item");
      parts.push(escBold(true), lineBuf(`${qty}x ${name}`), escBold(false));
      for (const offerLine of offerLinesForTicketItem(item)) {
        parts.push(escBold(true), lineBuf(offerLine), escBold(false));
      }
      const notes = String(item.notes || "").trim();
      if (notes) parts.push(escBold(true), lineBuf(`   Note: ${notes}`), escBold(false));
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
      const revision = Number(ticket.revision || ticket.dispatchSequence || 1);
      const idempotencyKey = reprint
        ? `${ticketId}:${printer.id}:REPRINT:${randomUUID().slice(0, 8)}`
        : `${ticketId}:${station}:${printer.id}:REV_${revision}`;
      const escposBase64 = formatTicketEscPos(ticket, {
        paperWidthMm: printer.paper_width_mm,
        copies: printer.copies,
        reprint,
        order
      });
      const jobId = `pjob_${randomUUID().slice(0, 12)}`;
      const ins = await client.query(
        `INSERT INTO anchor_local_print_jobs
         (id, tenant_id, printer_id, station, document_type, reference_id, idempotency_key, payload, escpos_base64, status, dispatch_sequence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'QUEUED', $10)
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
         RETURNING id, printer_id, station, document_type, reference_id, status`,
        [
          jobId, tenantId, printer.id, station, docType, ticketId, idempotencyKey,
          JSON.stringify({ orderId: order.id || ticket.orderId || null, tableCode: ticket.tableCode || order.tableCode || null, revision }),
          escposBase64,
          revision
        ]
      );
      if (ins.rowCount) {
        created.push({
          ...ins.rows[0],
          transport: printer.transport,
          target: printer.target
        });
      }
    }
  }
  return created;
}

export async function reclaimExpiredPrintLeases(client, { tenantId }) {
  const res = await client.query(
    `UPDATE anchor_local_print_jobs
     SET status='OUTCOME_UNCERTAIN',
         outcome_uncertain=TRUE,
         last_error=COALESCE(last_error, 'PRINT_LEASE_EXPIRED_OUTCOME_UNCERTAIN'),
         updated_at=NOW()
     WHERE tenant_id=$1
       AND status='DISPATCHED'
       AND lease_expires_at IS NOT NULL
       AND lease_expires_at < NOW()
     RETURNING id, printer_id, station, status, attempts`,
    [tenantId]
  );
  for (const row of res.rows) {
    await client.query(
      "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details) VALUES ($1, 'System', 'PRINT_JOB_LEASE_EXPIRED', 'print_job', $2, $3::jsonb)",
      [tenantId, row.id, JSON.stringify({ printerId: row.printer_id, station: row.station, attempts: row.attempts })]
    );
  }
  return res.rows;
}

export async function claimPendingPrintJobs(client, {
  tenantId,
  agentId = "",
  deviceId = null,
  isDevice = false,
  leaseSeconds = 45,
  limit = 20
}) {
  await reclaimExpiredPrintLeases(client, { tenantId });

  const res = await client.query(
    `SELECT j.id, j.printer_id, p.name AS printer_name, p.target, p.agent_id,
            j.station, j.document_type, j.reference_id, j.escpos_base64, j.attempts, j.dispatch_sequence
     FROM anchor_local_print_jobs j
     JOIN anchor_local_printers p ON p.id=j.printer_id
     WHERE j.tenant_id=$1 AND j.status='QUEUED' AND p.enabled=TRUE AND p.transport='WINDOWS_SPOOLER'
       AND (
         ($3=TRUE AND LOWER(COALESCE(p.agent_id,''))=LOWER($2))
         OR ($3=FALSE AND ($2='' OR p.agent_id IS NULL OR p.agent_id='' OR LOWER(p.agent_id)=LOWER($2)))
       )
     ORDER BY j.created_at ASC LIMIT $4 FOR UPDATE OF j SKIP LOCKED`,
    [tenantId, agentId, isDevice, limit]
  );
  if (res.rowCount) {
    const ids = res.rows.map((r) => r.id);
    const claimer = deviceId || agentId || "staff-poll";
    await client.query(
      `UPDATE anchor_local_print_jobs
       SET status='DISPATCHED',
           attempts=attempts+1,
           claimed_by_device_id=$2,
           lease_expires_at=NOW() + ($3 * INTERVAL '1 second'),
           outcome_uncertain=FALSE,
           updated_at=NOW()
       WHERE tenant_id=$1 AND id=ANY($4::text[])`,
      [tenantId, claimer, leaseSeconds, ids]
    );
  }
  return res.rows;
}

export async function retryPrintJob(client, { tenantId, jobId, actorId, reason = "OPERATOR_RETRY" }) {
  const cur = await client.query(
    "SELECT id, status, printer_id, station, attempts, outcome_uncertain FROM anchor_local_print_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
    [tenantId, jobId]
  );
  if (!cur.rowCount) {
    const e = new Error("PRINT_JOB_NOT_FOUND"); e.status = 404; throw e;
  }
  const job = cur.rows[0];
  if (!["FAILED", "OUTCOME_UNCERTAIN"].includes(job.status)) {
    const e = new Error("PRINT_JOB_NOT_RETRYABLE"); e.status = 409; throw e;
  }
  const upd = await client.query(
    `UPDATE anchor_local_print_jobs
     SET status='QUEUED',
         outcome_uncertain=FALSE,
         claimed_by_device_id=NULL,
         lease_expires_at=NULL,
         last_error=NULL,
         dispatch_sequence=dispatch_sequence+1,
         updated_at=NOW()
     WHERE tenant_id=$1 AND id=$2
     RETURNING id, printer_id, station, status, attempts, dispatch_sequence`,
    [tenantId, jobId]
  );
  await client.query(
    "INSERT INTO anchor_audit_events (tenant_id, actor_id, action, entity_type, entity_id, details) VALUES ($1,$2,'PRINT_JOB_RETRIED','print_job',$3,$4::jsonb)",
    [tenantId, actorId, jobId, JSON.stringify({ previousStatus: job.status, reason })]
  );
  const pRes = await client.query(
    "SELECT transport, target FROM anchor_local_printers WHERE tenant_id=$1 AND id=$2",
    [tenantId, upd.rows[0].printer_id]
  );
  return {
    ...upd.rows[0],
    transport: pRes.rows?.[0]?.transport || null,
    target: pRes.rows?.[0]?.target || null
  };
}


/**
 * Native ESC/POS document formatting, matching the proven settlement receipt
 * print path. Lines wrap to the configured paper width instead of raster clipping.
 */
export function formatCashierDocumentEscPos(document = {}, { paperWidthMm = 80, copies = 1 } = {}) {
  const cols = Number(paperWidthMm) === 58 ? 32 : 48;
  const sep = "-".repeat(cols);
  const docs = Array.isArray(document.documents) ? document.documents : [document];
  if (!docs.length || docs.length > 4) { const e = new Error("INVALID_CASHIER_DOCUMENTS"); e.status = 400; throw e; }
  const wrap = (value) => {
    const normalized = String(value ?? "").replace(/₹/g, "Rs. ").replace(/[•·]/g, "*")
      .replace(/[×]/g, "x").replace(/[–—]/g, "-").replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'").replace(/\t/g, "  |  ")
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").replace(/\s+/g, " ").trim();
    if (!normalized) return [""];
    const lines = []; let line = "";
    for (const word of normalized.split(" ")) {
      if (!line) { line = word; continue; }
      if ((line + " " + word).length <= cols) line += " " + word;
      else {
        lines.push(line);
        if (word.length <= cols) line = word;
        else { let rest = word; while (rest.length > cols) { lines.push(rest.slice(0, cols)); rest = rest.slice(cols); } line = rest; }
      }
    }
    if (line) lines.push(line);
    return lines;
  };
  const count = Math.max(1, Math.min(5, parseInt(copies, 10) || 1));
  const parts = [];
  for (let copy = 0; copy < count; copy++) {
    for (let index = 0; index < docs.length; index++) {
      const lines = Array.isArray(docs[index]?.lines) ? docs[index].lines : [];
      if (!lines.length) { const e = new Error("CASHIER_DOCUMENT_EMPTY"); e.status = 400; throw e; }
      parts.push(escInit(), escAlign(1), escBold(true));
      for (const line of lines.slice(0, 2)) for (const wrapped of wrap(line)) parts.push(lineBuf(wrapped));
      parts.push(escBold(false), escAlign(0), lineBuf(sep));
      for (const line of lines.slice(2)) for (const wrapped of wrap(line)) parts.push(lineBuf(wrapped));
      if (index < docs.length - 1) parts.push(lineBuf(sep), lineBuf(""));
      parts.push(lineBuf(sep), escCut());
    }
  }
  return Buffer.concat(parts).toString("base64");
}

/** Queue documents through the same CASHIER printer rows/agent path as settlement receipts. */
export async function enqueueCashierDocumentPrintJob(client, { tenantId, requestId, document, onlineAgents = new Set() } = {}) {
  const safeRequestId = String(requestId || "").trim();
  if (!/^[A-Za-z0-9._:-]{8,120}$/.test(safeRequestId)) { const e = new Error("PRINT_REQUEST_ID_REQUIRED"); e.status = 400; throw e; }
  const printersRes = await client.query(
    "SELECT * FROM anchor_local_printers WHERE tenant_id=$1 AND station='CASHIER' AND enabled=TRUE", [tenantId]
  );
  if (!printersRes.rowCount) return { jobs: [], fallbackToBrowser: true, reason: "NO_CASHIER_PRINTER_CONFIGURED" };
  const jobs = []; let hasDeliverablePrinter = false;
  for (const printer of printersRes.rows) {
    if (printer.transport === "WINDOWS_SPOOLER") {
      const assigned = String(printer.agent_id || "").trim().toLowerCase();
      if (assigned && !onlineAgents.has(assigned)) continue;
    }
    hasDeliverablePrinter = true;
    const escposBase64 = formatCashierDocumentEscPos(document, { paperWidthMm: printer.paper_width_mm, copies: printer.copies });
    const idempotencyKey = `CASHIER_DOC:${safeRequestId}:${printer.id}`;
    const jobId = `pjob_${randomUUID().slice(0, 12)}`;
    const ins = await client.query(
      `INSERT INTO anchor_local_print_jobs
       (id,tenant_id,printer_id,station,document_type,reference_id,idempotency_key,payload,escpos_base64,status)
       VALUES ($1,$2,$3,'CASHIER','BILL',$4,$5,$6::jsonb,$7,'QUEUED')
       ON CONFLICT (tenant_id,idempotency_key) DO NOTHING
       RETURNING id,printer_id,station,document_type,reference_id,status`,
      [jobId, tenantId, printer.id, safeRequestId, idempotencyKey,
        JSON.stringify({ requestId: safeRequestId, documentCount: document?.documents?.length || 1 }), escposBase64]
    );
    if (ins.rowCount) jobs.push({ ...ins.rows[0], transport: printer.transport, target: printer.target });
    else {
      const existing = await client.query(
        "SELECT id,printer_id,station,document_type,reference_id,status FROM anchor_local_print_jobs WHERE tenant_id=$1 AND idempotency_key=$2",
        [tenantId, idempotencyKey]
      );
      if (existing.rowCount) jobs.push({ ...existing.rows[0], transport: printer.transport, target: printer.target });
    }
  }
  return { jobs, fallbackToBrowser: !hasDeliverablePrinter, reason: hasDeliverablePrinter ? null : "CASHIER_PRINT_AGENT_OFFLINE" };
}

export async function enqueueCashierReceiptPrintJobs(client, {
  tenantId,
  settlementId = null,
  sessionId = null,
  reprint = false,
  autoPrintOnly = false,
  onlineAgents = new Set()
}) {
  let sRow = null;
  if (settlementId) {
    const sRes = await client.query(
      "SELECT * FROM anchor_local_settlements WHERE tenant_id=$1 AND id=$2",
      [tenantId, settlementId]
    );
    sRow = sRes.rows[0] || null;
  } else if (sessionId) {
    const sRes = await client.query(
      "SELECT * FROM anchor_local_settlements WHERE tenant_id=$1 AND session_id=$2 AND status='SETTLED' ORDER BY created_at DESC LIMIT 1",
      [tenantId, sessionId]
    );
    sRow = sRes.rows[0] || null;
  }
  if (!sRow) {
    const e = new Error("SETTLEMENT_NOT_FOUND"); e.status = 404; throw e;
  }

  const invRes = await client.query(
    "SELECT id, invoice_number, bill_number, bill_class, grand_total, data FROM anchor_local_invoices WHERE tenant_id=$1 AND correlation_id=$2 ORDER BY bill_class",
    [tenantId, sRow.correlation_id]
  );
  const payRes = await client.query(
    "SELECT payment_method, amount, reference_no FROM anchor_local_payments WHERE tenant_id=$1 AND correlation_id=$2 ORDER BY created_at",
    [tenantId, sRow.correlation_id]
  );

  const printersRes = await client.query(
    `SELECT * FROM anchor_local_printers WHERE tenant_id=$1 AND station='CASHIER' AND enabled=TRUE ${autoPrintOnly ? "AND auto_print=TRUE" : ""}`,
    [tenantId]
  );
  if (!printersRes.rowCount) {
    return { jobs: [], fallbackToBrowser: true, reason: "NO_CASHIER_PRINTER_CONFIGURED" };
  }

  const invoices = invRes.rows;
  const firstInv = invoices[0]?.data || {};
  const receiptData = {
    restaurantName: firstInv.restaurantName || "ANCHOR RESTAURANTOS",
    title: "SETTLEMENT RECEIPT",
    billNumber: firstInv.billNumber || invoices[0]?.bill_number || sRow.id,
    invoiceNumber: invoices.map((i) => i.invoice_number).join(" + "),
    tableCode: firstInv.tableCode || "-",
    items: invoices.flatMap((i) => (Array.isArray(i.data?.items) ? i.data.items : [])),
    billTotalBeforeRounding: Number(sRow.bill_total_before_rounding || sRow.grand_total),
    roundOffAmount: Number(sRow.round_off_amount || 0),
    grandTotalPayable: Number(sRow.grand_total_payable || sRow.grand_total),
    payments: payRes.rows.map((p) => ({ paymentMethod: p.payment_method, amount: Number(p.amount) }))
  };

  const jobs = [];
  let hasDeliverablePrinter = false;
  for (const printer of printersRes.rows) {
    if (printer.transport === "WINDOWS_SPOOLER") {
      const assigned = String(printer.agent_id || "").trim().toLowerCase();
      if (assigned && !onlineAgents.has(assigned)) {
        continue;
      }
    }
    hasDeliverablePrinter = true;
    const escposBase64 = formatReceiptEscPos(receiptData, {
      paperWidthMm: printer.paper_width_mm,
      copies: printer.copies
    });
    const idemKey = reprint
      ? `RECEIPT:${sRow.id}:${printer.id}:REPRINT:${randomUUID().slice(0, 8)}`
      : `RECEIPT:${sRow.id}:${printer.id}:INITIAL`;
    const jobId = `pjob_${randomUUID().slice(0, 12)}`;
    const ins = await client.query(
      `INSERT INTO anchor_local_print_jobs
       (id, tenant_id, printer_id, station, document_type, reference_id, idempotency_key, payload, escpos_base64, status)
       VALUES ($1,$2,$3,'CASHIER','BILL',$4,$5,$6::jsonb,$7,'QUEUED')
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING id, printer_id, station, document_type, reference_id, status`,
      [
        jobId, tenantId, printer.id, sRow.id, idemKey,
        JSON.stringify({ settlementId: sRow.id, sessionId: sRow.session_id, invoiceNumber: receiptData.invoiceNumber }),
        escposBase64
      ]
    );
    if (ins.rowCount) {
      jobs.push({ ...ins.rows[0], transport: printer.transport, target: printer.target });
    }
  }

  return {
    jobs,
    fallbackToBrowser: !hasDeliverablePrinter,
    reason: hasDeliverablePrinter ? null : "CASHIER_PRINT_AGENT_OFFLINE"
  };
}

export function sendRawTcp9100(target, rawBuffer, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const [host, portStr] = String(target || "").split(":");
    const port = parseInt(portStr || "9100", 10) || 9100;
    if (!host) return reject(new Error("INVALID_PRINTER_HOST"));
    let transmitted = false;
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      transmitted = true;
      socket.end(rawBuffer, () => resolve({ ok: true, transmitted: true }));
    });
    socket.once("timeout", () => {
      socket.destroy();
      const err = new Error(`TCP_TIMEOUT:${host}:${port}`);
      err.transmitted = transmitted;
      reject(err);
    });
    socket.once("error", (err) => {
      err.transmitted = transmitted;
      reject(err);
    });
  });
}

export async function dispatchRawTcpJob(database, { tenantId, job, transportFn = sendRawTcp9100 }) {
  try {
    await transportFn(job.target, Buffer.from(job.escpos_base64 || "", "base64"));
    const res = await database.query(
      `UPDATE anchor_local_print_jobs
       SET status='SPOOLER_ACCEPTED', spooler_accepted_at=NOW(), outcome_uncertain=FALSE, updated_at=NOW()
       WHERE tenant_id=$1 AND id=$2 RETURNING id, printer_id, station, status`,
      [tenantId, job.id]
    );
    return res.rows[0];
  } catch (err) {
    const nextStatus = err.transmitted ? "OUTCOME_UNCERTAIN" : "FAILED";
    const res = await database.query(
      `UPDATE anchor_local_print_jobs
       SET status=$1, outcome_uncertain=$2, last_error=$3, updated_at=NOW()
       WHERE tenant_id=$4 AND id=$5 RETURNING id, printer_id, station, status, outcome_uncertain, last_error`,
      [nextStatus, Boolean(err.transmitted), String(err.message || "TCP_ERROR").slice(0, 500), tenantId, job.id]
    );
    return res.rows[0];
  }
}

/**
 * Safely dispatches only queued, non-uncertain RAW_TCP_9100 jobs belonging to the tenant.
 * Never dispatches WINDOWS_SPOOLER jobs and never auto-resends OUTCOME_UNCERTAIN jobs.
 */
export async function dispatchRawTcpJobsIfNeeded(database, { tenantId, jobs = [], transportFn = sendRawTcp9100 }) {
  const results = [];
  if (!Array.isArray(jobs) || !jobs.length) return results;

  for (const j of jobs) {
    if (!j || !j.id) continue;
    if (j.transport && j.transport !== "RAW_TCP_9100") continue;

    const jobRes = await database.query(
      `SELECT j.id, j.status, j.outcome_uncertain, j.escpos_base64, p.transport, p.target, p.enabled
       FROM anchor_local_print_jobs j
       JOIN anchor_local_printers p ON p.id=j.printer_id
       WHERE j.tenant_id=$1 AND p.tenant_id=$1 AND j.id=$2`,
      [tenantId, j.id]
    );
    if (!jobRes.rowCount) continue;
    const row = jobRes.rows[0];
    if (!row.enabled || row.transport !== "RAW_TCP_9100") continue;
    if (row.status !== "QUEUED" || row.outcome_uncertain) continue;

    results.push(await dispatchRawTcpJob(database, { tenantId, job: row, transportFn }));
  }
  return results;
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
