import assert from "node:assert/strict";

export async function runSmokeShift({ env, seeded, browserPool, printAgent }) {
  const { baseUrl, database: db } = env;
  const { staff, tables, tenantId, registerId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  // 1. Virtual Print Agent authenticates & sends heartbeat
  step("Virtual Print Agent authenticates and sends heartbeat");
  await printAgent.authenticate();
  await printAgent.heartbeat();

  // 2. Five independent browser contexts log in via real UIs
  step("Captain A logs into /captain PIN pad");
  const capA = await browserPool.loginCaptainPwa("captainA", baseUrl, staff.captainA.pin);

  step("Captain B logs into /captain PIN pad");
  const capB = await browserPool.loginCaptainPwa("captainB", baseUrl, staff.captainB.pin);

  step("Kitchen logs into /lan PIN form");
  const kdsPage = await browserPool.loginLanWorkspace("kitchen", baseUrl, staff.chef.pin);
  await kdsPage.click('nav button[data-tab="kitchen"]');

  step("Bar logs into /lan PIN form");
  const bdsPage = await browserPool.loginLanWorkspace("bar", baseUrl, staff.bartender.pin);
  await bdsPage.click('nav button[data-tab="bar"]');

  step("Cashier logs into /app PinPadView");
  const cashPage = await browserPool.loginAppPin("cashier", baseUrl, staff.cashier.pin);

  // 3. Captain A seats Table T-01 and places Food + Bar order via /captain UI
  const table1 = tables[0];
  step(`Captain A seats ${table1.code} via floor grid`);
  await capA.click(`#floor-grid [data-table="${table1.id}"]`);
  await capA.waitForSelector("#seat-modal:not([hidden])", { timeout: 8000 });
  await capA.click('#guest-chips .g-chip[data-g="2"]');
  await capA.waitForSelector("#view-order:not([hidden])", { timeout: 8000 });

  step("Captain A adds Paneer Tikka (Food) and Single Malt 60ml (Bar) to draft");
  await capA.click('#menu-grid button:has-text("Paneer Tikka")');
  await capA.click('#menu-grid button:has-text("Single Malt")');
  await capA.waitForSelector("#variant-modal:not([hidden])", { timeout: 8000 });
  await capA.click('#var-list .var-btn:has-text("60 ml")');

  step("Captain A confirms and fires KOT + BOT");
  await capA.click("#btn-fire-order");
  await capA.waitForFunction(
    () => document.querySelectorAll("#live-items-list > *").length >= 2,
    null,
    { timeout: 10000 }
  );

  // 4. Captain B sees T-01 occupied on floor and seats T-02 simultaneously
  const table2 = tables[1];
  step(`Captain B refreshes floor, sees ${table1.code} active, and seats ${table2.code}`);
  await capB.waitForSelector(`#floor-grid [data-table="${table1.id}"].active`, { timeout: 10000 });
  await capB.click(`#floor-grid [data-table="${table2.id}"]`);
  await capB.waitForSelector("#seat-modal:not([hidden])", { timeout: 8000 });
  await capB.click('#guest-chips .g-chip[data-g="4"]');
  await capB.waitForSelector("#view-order:not([hidden])", { timeout: 8000 });

  // 5. Virtual Print Agent drains KOT & BOT jobs
  step("Virtual Print Agent claims and acks KOT + BOT print jobs");
  const kotBotPrint = await printAgent.drainPending({ ackStatus: "SPOOLER_ACCEPTED" });
  assert.ok(kotBotPrint.acked.length >= 2, `Expected >=2 KOT/BOT print jobs, got ${kotBotPrint.acked.length}`);

  // 6. Kitchen transitions KOT: PREPARING -> READY in /lan browser context
  step("Kitchen marks KOT PREPARING then READY in browser");
  await kdsPage.waitForSelector('#kitchen-queue [data-state="PREPARING"]', { timeout: 10000 });
  await kdsPage.click('#kitchen-queue [data-state="PREPARING"]');
  await kdsPage.waitForSelector('#kitchen-queue [data-state="READY"]', { timeout: 10000 });
  await kdsPage.click('#kitchen-queue [data-state="READY"]');
  await kdsPage.waitForFunction(
    () => !document.querySelector('#kitchen-queue [data-state="READY"]'),
    null,
    { timeout: 10000 }
  );

  // 7. Bar transitions BOT: PREPARING -> READY in /lan browser context
  step("Bar marks BOT PREPARING then READY in browser");
  await bdsPage.waitForSelector('#bar-queue [data-state="PREPARING"]', { timeout: 10000 });
  await bdsPage.click('#bar-queue [data-state="PREPARING"]');
  await bdsPage.waitForSelector('#bar-queue [data-state="READY"]', { timeout: 10000 });
  await bdsPage.click('#bar-queue [data-state="READY"]');
  await bdsPage.waitForFunction(
    () => !document.querySelector('#bar-queue [data-state="READY"]'),
    null,
    { timeout: 10000 }
  );

  // 8. Verify real PostgreSQL stock deduction happened for T-01
  step("Verify Kitchen and Bar stock balances deducted in PostgreSQL");
  const paneerBal = await db.query(
    "SELECT quantity::numeric AS qty FROM anchor_local_stock_balances WHERE tenant_id = $1 AND item_code = 'RAW-PANEER'",
    [tenantId]
  );
  const maltBal = await db.query(
    "SELECT quantity::numeric AS qty FROM anchor_local_stock_balances WHERE tenant_id = $1 AND item_code = 'BAR-MALT'",
    [tenantId]
  );
  assert.equal(Number(paneerBal.rows[0].qty), 19.75);
  assert.equal(Number(maltBal.rows[0].qty), 9.94);

  // 9. Cashier settles Table T-01 using Cashier's authenticated browser context
  step("Cashier previews bill and settles T-01 via authenticated /app browser context");
  const sessRes = await db.query(
    "SELECT id FROM anchor_local_table_sessions WHERE tenant_id = $1 AND table_id = $2 AND status <> 'CLOSED' ORDER BY opened_at DESC LIMIT 1",
    [tenantId, table1.id]
  );
  assert.equal(sessRes.rowCount, 1, "Expected open session for T-01");
  const sessionId = sessRes.rows[0].id;

  const settleOutcome = await cashPage.evaluate(async ({ sessionId: sid, registerId: rid }) => {
    let token = "";
    try {
      const raw = localStorage.getItem("anchor_access_token");
      if (raw) token = JSON.parse(raw)?.token || raw;
    } catch {}
    const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const billResp = await fetch(`/api/sessions/${sid}/bill?serviceCharge=true`, { headers });
    const billData = await billResp.json();
    if (!billResp.ok) return { ok: false, stage: "bill", status: billResp.status, body: billData };

    const payable = Number(billData.taxResult.grandTotalPayable);
    const settleResp = await fetch(`/api/sessions/${sid}/settle`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        idempotencyKey: `e2e_settle_${sid}`,
        closeSession: true,
        registerId: rid,
        entries: [{ paymentMethod: "UPI", amount: payable }]
      })
    });
    const settleData = await settleResp.json();
    return { ok: settleResp.ok, status: settleResp.status, payable, body: settleData };
  }, { sessionId, registerId });

  assert.equal(settleOutcome.ok, true, `Cashier settle failed: ${JSON.stringify(settleOutcome)}`);
  assert.equal(settleOutcome.body.invoices.length, 2, "Expected split FOOD + BAR invoices");
  assert.equal(settleOutcome.body.session.status, "CLOSED");

  // 10. Virtual Print Agent drains Cashier receipt print job
  step("Virtual Print Agent claims and acks Cashier receipt print job");
  const receiptPrint = await printAgent.drainPending({ ackStatus: "SPOOLER_ACCEPTED" });
  assert.ok(receiptPrint.acked.length >= 1, "Expected >=1 Cashier receipt print job");

  return {
    name: "smoke-shift",
    status: "PASSED",
    sequence,
    metrics: {
      settledPayable: settleOutcome.payable,
      invoicesIssued: settleOutcome.body.invoices.length,
      kotBotPrinted: kotBotPrint.acked.length,
      receiptsPrinted: receiptPrint.acked.length,
      paneerRemainingKg: Number(paneerBal.rows[0].qty),
      maltRemainingLtr: Number(maltBal.rows[0].qty)
    }
  };
}
