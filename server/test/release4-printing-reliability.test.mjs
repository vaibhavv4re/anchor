import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken, generateDeviceSecret, hashSecret } from "../src/security.mjs";
import { dispatchRawTcpJob, enqueueTicketPrintJobs } from "../src/services/printService.mjs";

test("Windows print-agent uses SPOOLER_ACCEPTED and retries ack on transient errors", () => {
  const agent = readFileSync(new URL("../agent/print-agent.ps1", import.meta.url), "utf8");
  assert.match(agent, /SPOOLER_ACCEPTED/);
  assert.match(agent, /Send-JobAckWithRetry/);
});

test("RAW TCP dispatch distinguishes pre-transmission FAILED from post-transmission OUTCOME_UNCERTAIN", async () => {
  const updates = [];
  const mockDb = {
    async query(sql, params) {
      updates.push(params);
      return {
        rowCount: 1,
        rows: [{ id: params[params.length - 1], status: params[0], outcome_uncertain: params[1], last_error: params[2] }]
      };
    }
  };

  const preErr = new Error("ECONNREFUSED");
  preErr.transmitted = false;
  const r1 = await dispatchRawTcpJob(mockDb, {
    tenantId: "t1",
    job: { id: "j1", target: "192.168.1.50:9100", escpos_base64: "G0A=" },
    transportFn: async () => { throw preErr; }
  });
  assert.equal(r1.status, "FAILED");
  assert.equal(r1.outcome_uncertain, false);

  const postErr = new Error("TCP_TIMEOUT_MID_WRITE");
  postErr.transmitted = true;
  const r2 = await dispatchRawTcpJob(mockDb, {
    tenantId: "t1",
    job: { id: "j2", target: "192.168.1.50:9100", escpos_base64: "G0A=" },
    transportFn: async () => { throw postErr; }
  });
  assert.equal(r2.status, "OUTCOME_UNCERTAIN");
  assert.equal(r2.outcome_uncertain, true);
});

test("real PostgreSQL: Release 4 printing reliability (leases, concurrent claims, ticket additions, cashier receipts, fallback, RBAC)", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const db = createDatabase(dbUrl);
  let pgAvailable = false;
  try {
    pgAvailable = await db.ping();
  } catch {
    pgAvailable = false;
  }
  if (!pgAvailable) {
    await db.close();
    t.skip("Local PostgreSQL not reachable");
    return;
  }

  await db.migrate();
  const suffix = randomUUID().slice(0, 8);
  const tenantId = `tenant_rel4_${suffix}`;
  const cashierId = `cash_rel4_${suffix}`;
  const waiterId = `wait_rel4_${suffix}`;
  const areaId = `area_rel4_${suffix}`;
  const tableId = `tbl_rel4_${suffix}`;
  const sessId = `sess_rel4_${suffix}`;
  const cashierTok = issueToken();
  const waiterTok = issueToken();

  t.after(async () => {
    try {
      await db.query("DELETE FROM anchor_audit_events WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_print_jobs WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_printers WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_device_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_print_agents WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_payment_allocations WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_payments WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_invoices WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_settlements WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_bill_revisions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tickets WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_orders WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_table_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tables WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_dining_areas WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_menu_items WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_invoice_sequences WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_staff WHERE tenant_id=$1", [tenantId]);
      await db.query("DELETE FROM anchor_local_tenants WHERE id=$1", [tenantId]);
    } finally {
      await db.close();
    }
  });

  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Rel4 Test', 'Rel4 Test LLP')", [tenantId]);
  await db.query(
    `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status)
     VALUES ($1, $2, 'Cashier Rel4', 'role-cashier', 'cashier', 'scrypt$00$00', 'ACTIVE'),
            ($3, $2, 'Waiter Rel4', 'role-waiter', 'floor', 'scrypt$00$00', 'ACTIVE')`,
    [cashierId, tenantId, waiterId]
  );
  await db.query(
    `INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours'),
            ($5, $2, $6, $7, NOW() + INTERVAL '2 hours')`,
    [randomUUID(), tenantId, cashierId, cashierTok.hash, randomUUID(), waiterId, waiterTok.hash]
  );
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'MAIN', 'Main', 'DINING')", [areaId, tenantId]);
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-41', 41)", [tableId, tenantId, areaId]);
  await db.query(
    "INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, 'T-41', 41, 'OCCUPIED', 'UNBILLED', $4)",
    [sessId, tenantId, tableId, waiterId]
  );
  await db.query(
    `INSERT INTO anchor_local_menu_items (id, tenant_id, item_code, item_name, category, selling_price, tax_profile, routing)
     VALUES ($1, $2, 'FOOD-41', 'Dal Fry', 'MAINS', 250, 'GST_5', 'KITCHEN_LINE'),
            ($3, $2, 'BAR-41', 'Craft Beer', 'BEER', 300, 'LIQUOR_VAT', 'BAR')`,
    [`m1_${suffix}`, tenantId, `m2_${suffix}`]
  );

  // Register 3 printers: Kitchen, Bar, Cashier
  await db.query(
    `INSERT INTO anchor_local_printers (id, tenant_id, name, station, transport, target, agent_id, enabled, auto_print)
     VALUES ($1, $2, 'Kitchen Printer', 'KITCHEN', 'WINDOWS_SPOOLER', 'EPSON-K', 'KIT-PC', TRUE, TRUE),
            ($3, $2, 'Bar Printer', 'BAR', 'WINDOWS_SPOOLER', 'EPSON-B', 'BAR-PC', TRUE, TRUE),
            ($4, $2, 'Cashier Printer', 'CASHIER', 'WINDOWS_SPOOLER', 'EPSON-C', 'CASH-PC', TRUE, TRUE)`,
    [`prt_k_${suffix}`, tenantId, `prt_b_${suffix}`, `prt_c_${suffix}`]
  );

  // Register 3 dedicated print-agent devices
  const kitSecret = generateDeviceSecret();
  const barSecret = generateDeviceSecret();
  const cashSecret = generateDeviceSecret();
  for (const [devId, agId, sec] of [
    [`dev_k_${suffix}`, "KIT-PC", kitSecret],
    [`dev_b_${suffix}`, "BAR-PC", barSecret],
    [`dev_c_${suffix}`, "CASH-PC", cashSecret]
  ]) {
    await db.query(
      `INSERT INTO anchor_local_print_agents (id, tenant_id, device_id, agent_id, hostname, credential_hash, status)
       VALUES ($1, $2, $3, $4, $4, $5, 'ACTIVE')`,
      [`pa_${devId}`, tenantId, devId, agId, await hashSecret(sec)]
    );
  }

  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const cashierHeaders = { Authorization: `Bearer ${cashierTok.token}`, "Content-Type": "application/json" };
  const waiterHeaders = { Authorization: `Bearer ${waiterTok.token}`, "Content-Type": "application/json" };

  async function authDevice(deviceId, deviceSecret) {
    const res = await fetch(`${baseUrl}/api/print-agents/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId, deviceSecret })
    });
    assert.equal(res.status, 200);
    return (await res.json()).token;
  }

  const kitToken = await authDevice(`dev_k_${suffix}`, kitSecret);
  const barToken = await authDevice(`dev_b_${suffix}`, barSecret);
  const cashToken = await authDevice(`dev_c_${suffix}`, cashSecret);

  // 1. Seed order & enqueue KOT + BOT, then add a second KOT ticket to the same order
  const ordId = `ord_r4_${suffix}`;
  await db.query(
    `INSERT INTO anchor_local_orders (id, tenant_id, session_id, idempotency_key, order_number, order_status, subtotal, payload)
     VALUES ($1, $2, $3, $4, 'ORD-41', 'CONFIRMED', 550, $5::jsonb)`,
    [
      ordId, tenantId, sessId, `ik_${suffix}`,
      JSON.stringify({
        items: [
          { itemCode: "FOOD-41", itemName: "Dal Fry", quantity: 1, unitPrice: 250, category: "MAINS" },
          { itemCode: "BAR-41", itemName: "Craft Beer", quantity: 1, unitPrice: 300, category: "BEER" }
        ],
        tickets: [
          { id: `kot1_${suffix}`, station: "KITCHEN", items: [{ itemName: "Dal Fry", quantity: 1 }] },
          { id: `bot1_${suffix}`, station: "BAR", items: [{ itemName: "Craft Beer", quantity: 1 }] }
        ]
      })
    ]
  );

  await db.transaction((client) => enqueueTicketPrintJobs(client, {
    tenantId,
    order: { id: ordId, tableCode: "T-41", orderNumber: "ORD-41" },
    tickets: [
      { id: `kot1_${suffix}`, station: "KITCHEN", items: [{ itemName: "Dal Fry", quantity: 1 }] },
      { id: `bot1_${suffix}`, station: "BAR", items: [{ itemName: "Craft Beer", quantity: 1 }] }
    ]
  }));

  // Same ticket retried + new ticket kot2 added to same order -> only kot2 creates a new job
  const added = await db.transaction((client) => enqueueTicketPrintJobs(client, {
    tenantId,
    order: { id: ordId, tableCode: "T-41", orderNumber: "ORD-41" },
    tickets: [
      { id: `kot1_${suffix}`, station: "KITCHEN", items: [{ itemName: "Dal Fry", quantity: 1 }] },
      { id: `kot2_${suffix}`, station: "KITCHEN", items: [{ itemName: "Dal Fry", quantity: 1 }] }
    ]
  }));
  assert.equal(added.length, 1);

  // 2. Concurrent claims by KIT-PC (2 parallel polls) and BAR-PC: zero double claims & strict routing
  const [kitPoll1, kitPoll2, barPoll] = await Promise.all([
    fetch(`${baseUrl}/api/print-jobs/pending`, { headers: { Authorization: `Bearer ${kitToken}` } }),
    fetch(`${baseUrl}/api/print-jobs/pending`, { headers: { Authorization: `Bearer ${kitToken}` } }),
    fetch(`${baseUrl}/api/print-jobs/pending`, { headers: { Authorization: `Bearer ${barToken}` } })
  ]);
  const kitJobs = [...(await kitPoll1.json()).jobs, ...(await kitPoll2.json()).jobs];
  const barJobs = (await barPoll.json()).jobs;
  assert.equal(kitJobs.length, 2);
  assert.ok(kitJobs.every((j) => j.station === "KITCHEN"));
  assert.equal(barJobs.length, 1);
  assert.equal(barJobs[0].station, "BAR");

  // 3. Agent crashes after claiming kitJobs[0] -> expire lease -> next poll marks OUTCOME_UNCERTAIN (not QUEUED)
  await db.query(
    "UPDATE anchor_local_print_jobs SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE id=$1",
    [kitJobs[0].id]
  );
  const reclaimPoll = await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: { Authorization: `Bearer ${kitToken}` } });
  assert.equal((await reclaimPoll.json()).jobs.length, 0);

  const uncertainRow = await db.query("SELECT status, outcome_uncertain FROM anchor_local_print_jobs WHERE id=$1", [kitJobs[0].id]);
  assert.equal(uncertainRow.rows[0].status, "OUTCOME_UNCERTAIN");
  assert.equal(uncertainRow.rows[0].outcome_uncertain, true);

  // Operator explicitly retries OUTCOME_UNCERTAIN job -> moves back to QUEUED, then ack SPOOLER_ACCEPTED
  const retryRes = await fetch(`${baseUrl}/api/print-jobs/${kitJobs[0].id}/retry`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ reason: "PRINTER_CONFIRMED_EMPTY" })
  });
  assert.equal(retryRes.status, 200);
  const reClaim = await (await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: { Authorization: `Bearer ${kitToken}` } })).json();
  assert.equal(reClaim.jobs.length, 1);

  const ackRes = await fetch(`${baseUrl}/api/print-jobs/${kitJobs[0].id}/ack`, {
    method: "POST",
    headers: { Authorization: `Bearer ${kitToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "SPOOLER_ACCEPTED" })
  });
  assert.equal(ackRes.status, 200);
  const ackBody = await ackRes.json();
  assert.equal(ackBody.job.status, "SPOOLER_ACCEPTED");
  assert.ok(ackBody.job.spooler_accepted_at);

  // 4. Unauthorized waiter cannot trigger restricted reprint
  const unauthReprint = await fetch(`${baseUrl}/api/print-jobs/reprint`, {
    method: "POST",
    headers: waiterHeaders,
    body: JSON.stringify({ orderId: ordId })
  });
  assert.equal(unauthReprint.status, 403);

  // 5. Settle bill -> cashier receipt fallback when CASH-PC offline -> silent enqueue when CASH-PC online -> retry without duplicate settlement
  const prev = await (await fetch(`${baseUrl}/api/sessions/${sessId}/bill?serviceCharge=true`, { headers: cashierHeaders })).json();
  const payable = Number(prev.taxResult.grandTotalPayable);
  const settleRes = await fetch(`${baseUrl}/api/sessions/${sessId}/settle`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({
      idempotencyKey: `set_r4_${suffix}`,
      entries: [{ paymentMethod: "UPI", amount: payable, referenceNo: "UTR-41" }]
    })
  });
  assert.equal(settleRes.status, 201);
  const settled = await settleRes.json();

  // CASH-PC offline -> browser fallback returned
  const fbRes = await fetch(`${baseUrl}/api/print-jobs/receipt`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ settlementId: settled.settlementId })
  });
  assert.equal(fbRes.status, 200);
  const fbBody = await fbRes.json();
  assert.equal(fbBody.fallbackToBrowser, true);
  assert.equal(fbBody.jobs.length, 0);

  // CASH-PC sends heartbeat -> receipt enqueued silently with Release 2 round-off & tenders
  await fetch(`${baseUrl}/api/print-agents/heartbeat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cashToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ printers: ["EPSON-C"] })
  });
  const rcptRes = await fetch(`${baseUrl}/api/print-jobs/receipt`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ settlementId: settled.settlementId })
  });
  assert.equal(rcptRes.status, 201);
  const rcptBody = await rcptRes.json();
  assert.equal(rcptBody.fallbackToBrowser, false);
  assert.equal(rcptBody.jobs.length, 1);

  const cashPoll = await (await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: { Authorization: `Bearer ${cashToken}` } })).json();
  assert.equal(cashPoll.jobs.length, 1);
  const receiptAscii = Buffer.from(cashPoll.jobs[0].escpos_base64, "base64").toString("ascii");
  assert.match(receiptAscii, /Round Off \(\+\)/);
  assert.match(receiptAscii, /TOTAL PAYABLE/);
  assert.match(receiptAscii, /Paid \(UPI\)/);

  // Receipt reprint does NOT create another settlement
  const rcptReprint = await fetch(`${baseUrl}/api/print-jobs/receipt`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ settlementId: settled.settlementId, reprint: true })
  });
  assert.equal(rcptReprint.status, 201);
  const settleCount = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_settlements WHERE tenant_id=$1", [tenantId]);
  assert.equal(settleCount.rows[0].cnt, 1);

  // 6. Post-settlement auto-receipt already verified fallback when offline; now verify automatic receiptPrint on a fresh session when CASH-PC is online
  const sess2Id = `sess2_r4_${suffix}`;
  const tbl2Id = `tbl2_r4_${suffix}`;
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-42', 42)", [tbl2Id, tenantId, areaId]);
  await db.query("INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, 'T-42', 42, 'OCCUPIED', 'UNBILLED', $4)", [sess2Id, tenantId, tbl2Id, waiterId]);
  await db.query(
    `INSERT INTO anchor_local_orders (id, tenant_id, session_id, idempotency_key, order_number, order_status, subtotal, payload)
     VALUES ($1, $2, $3, $4, 'ORD-42', 'CONFIRMED', 250, $5::jsonb)`,
    [`ord2_r4_${suffix}`, tenantId, sess2Id, `ik2_${suffix}`, JSON.stringify({ items: [{ itemCode: "FOOD-41", itemName: "Dal Fry", quantity: 1, unitPrice: 250, category: "MAINS" }] })]
  );
  const prev2 = await (await fetch(`${baseUrl}/api/sessions/${sess2Id}/bill?serviceCharge=true`, { headers: cashierHeaders })).json();
  const settle2Res = await fetch(`${baseUrl}/api/sessions/${sess2Id}/settle`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ idempotencyKey: `set2_r4_${suffix}`, entries: [{ paymentMethod: "CASH", amount: Number(prev2.taxResult.grandTotalPayable) }] })
  });
  assert.equal(settle2Res.status, 201);
  const settle2Body = await settle2Res.json();
  assert.ok(settle2Body.receiptPrint);
  assert.equal(settle2Body.receiptPrint.fallbackToBrowser, false);
  assert.equal(settle2Body.receiptPrint.jobs.length, 1);

  // 7. RAW_TCP_9100 integration across order creation, amendment, reprint, and explicit retry (with real TCP listener)
  const receivedTcpChunks = [];
  const tcpServer = net.createServer((sock) => {
    const chunks = [];
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => {
      receivedTcpChunks.push(Buffer.concat(chunks).toString("ascii"));
      sock.destroy();
    });
  });
  await new Promise((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    tcpServer.closeAllConnections?.();
    return new Promise((resolve) => tcpServer.close(resolve));
  });
  const tcpPort = tcpServer.address().port;

  // Replace Kitchen printer with RAW_TCP_9100 initially pointing to an unreachable port (127.0.0.1:1), plus broken Cashier TCP printer
  await db.query("UPDATE anchor_local_printers SET enabled=FALSE WHERE tenant_id=$1", [tenantId]);
  await db.query(
    `INSERT INTO anchor_local_printers (id, tenant_id, name, station, transport, target, enabled, auto_print)
     VALUES ($1, $2, 'Kitchen TCP', 'KITCHEN', 'RAW_TCP_9100', '127.0.0.1:1', TRUE, TRUE),
            ($3, $2, 'Cashier TCP Broken', 'CASHIER', 'RAW_TCP_9100', '127.0.0.1:1', TRUE, TRUE)`,
    [`prt_ktcp_${suffix}`, tenantId, `prt_ctcp_${suffix}`]
  );

  // Order creation with unreachable TCP port -> FAILED cleanly without losing job
  const sess3Id = `sess3_r4_${suffix}`;
  const tbl3Id = `tbl3_r4_${suffix}`;
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-43', 43)", [tbl3Id, tenantId, areaId]);
  await db.query("INSERT INTO anchor_local_table_sessions (id, tenant_id, table_id, table_code, table_number, status, bill_status, opened_by) VALUES ($1, $2, $3, 'T-43', 43, 'OCCUPIED', 'UNBILLED', $4)", [sess3Id, tenantId, tbl3Id, waiterId]);

  const ord3Res = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: waiterHeaders,
    body: JSON.stringify({
      sessionId: sess3Id,
      idempotencyKey: `ord3_ik_${suffix}`,
      items: [{ itemCode: "FOOD-41", quantity: 1 }]
    })
  });
  assert.equal(ord3Res.status, 201);
  const ord3Body = await ord3Res.json();
  const tcpJobId = ord3Body.order.printJobs[0].id;
  const failedTcpRow = await db.query("SELECT status FROM anchor_local_print_jobs WHERE id=$1", [tcpJobId]);
  assert.equal(failedTcpRow.rows[0].status, "FAILED");

  // Point Kitchen TCP printer to live tcpPort and explicitly retry -> SPOOLER_ACCEPTED and data received
  await db.query("UPDATE anchor_local_printers SET target=$1 WHERE id=$2", [`127.0.0.1:${tcpPort}`, `prt_ktcp_${suffix}`]);
  const tcpRetryRes = await fetch(`${baseUrl}/api/print-jobs/${tcpJobId}/retry`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ reason: "PRINTER_BACK_ONLINE" })
  });
  assert.equal(tcpRetryRes.status, 200);
  const retriedTcpRow = await db.query("SELECT status FROM anchor_local_print_jobs WHERE id=$1", [tcpJobId]);
  assert.equal(retriedTcpRow.rows[0].status, "SPOOLER_ACCEPTED");
  assert.equal(receivedTcpChunks.length, 1);

  // Order amendment (PATCH /api/orders/:id adding a new QUEUED ticket) -> dispatches via RAW TCP
  const amendRes = await fetch(`${baseUrl}/api/orders/${ord3Body.order.id}`, {
    method: "PATCH",
    headers: waiterHeaders,
    body: JSON.stringify({
      tickets: [
        ...ord3Body.order.tickets,
        { id: `kot_add_${suffix}`, station: "KITCHEN", status: "QUEUED", items: [{ itemName: "Dal Fry", quantity: 2 }] }
      ]
    })
  });
  assert.equal(amendRes.status, 200);
  assert.equal(receivedTcpChunks.length, 2);

  // Manual reprint -> dispatches via RAW TCP
  const tcpReprintRes = await fetch(`${baseUrl}/api/print-jobs/reprint`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ orderId: ord3Body.order.id, ticketId: `kot_add_${suffix}` })
  });
  assert.equal(tcpReprintRes.status, 201);
  assert.equal(receivedTcpChunks.length, 3);

  // Settlement succeeds even when Cashier RAW_TCP printer fails (127.0.0.1:1)
  const prev3 = await (await fetch(`${baseUrl}/api/sessions/${sess3Id}/bill?serviceCharge=true`, { headers: cashierHeaders })).json();
  const settle3Res = await fetch(`${baseUrl}/api/sessions/${sess3Id}/settle`, {
    method: "POST",
    headers: cashierHeaders,
    body: JSON.stringify({ idempotencyKey: `set3_r4_${suffix}`, entries: [{ paymentMethod: "CASH", amount: Number(prev3.taxResult.grandTotalPayable) }] })
  });
  assert.equal(settle3Res.status, 201);
  const settle3Body = await settle3Res.json();
  assert.equal(settle3Body.session.bill_status, "PAID");
  assert.equal(settle3Body.receiptPrint.jobs.length, 1);
  const brokenRcptJob = await db.query("SELECT status FROM anchor_local_print_jobs WHERE id=$1", [settle3Body.receiptPrint.jobs[0].id]);
  assert.equal(brokenRcptJob.rows[0].status, "FAILED");
});
