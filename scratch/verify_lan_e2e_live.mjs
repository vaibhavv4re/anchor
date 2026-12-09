import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../server/src/config.mjs";
import { createDatabase } from "../server/src/database.mjs";
import { createHttpServer } from "../server/src/server.mjs";

const config = loadConfig();
const database = createDatabase(config.databaseUrl);
await database.migrate();

const server = createHttpServer({ database });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  // 1. Health & /app static hosting
  const readyRes = await fetch(`${base}/health/ready`);
  assert.equal(readyRes.status, 200);
  const readyJson = await readyRes.json();
  assert.equal(readyJson.checks.postgres, true);

  const appRes = await fetch(`${base}/app`);
  assert.equal(appRes.status, 200);

  // 2. Staff Login (Captain PIN 111111, Kitchen 222222, Bar 333333, Cashier 444444)
  const login = async (pin) => {
    const r = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin })
    });
    assert.equal(r.status, 200, `Login failed for PIN ${pin}`);
    return r.json();
  };

  const waiter = await login("111111");
  const chef = await login("222222");
  const bartender = await login("333333");
  const cashier = await login("444444");
  assert.ok(waiter.token && waiter.staff.tenantId);

  // 3. Floor & Menu
  const floorRes = await fetch(`${base}/api/floor`, { headers: { Authorization: `Bearer ${waiter.token}` } });
  assert.equal(floorRes.status, 200);
  const floor = await floorRes.json();
  assert.ok(floor.tables.length >= 1);

  const menuRes = await fetch(`${base}/api/menu`, { headers: { Authorization: `Bearer ${waiter.token}` } });
  assert.equal(menuRes.status, 200);
  const menu = await menuRes.json();
  assert.ok(menu.items.length >= 2);

  // Clean up any leftover test session on table-1 from previous runs
  const tableId = floor.tables[0].id;
  await database.query("UPDATE anchor_local_table_sessions SET status='CLOSED', closed_at=NOW() WHERE table_id=$1 AND status='OCCUPIED'", [tableId]);

  // 4. Seat Table
  const seatRes = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${waiter.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ tableId, guestCount: 2 })
  });
  assert.equal(seatRes.status, 201);
  const { session } = await seatRes.json();

  // 5. Place Order (1 Food + 1 Bar)
  const ordRes = await fetch(`${base}/api/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${waiter.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: session.id,
      idempotencyKey: `e2e-ord-${randomUUID()}`,
      items: [
        { itemCode: "ITEM-001", quantity: 1 },
        { itemCode: "DRINK-001", quantity: 1 }
      ]
    })
  });
  assert.equal(ordRes.status, 201);
  const { order } = await ordRes.json();
  assert.equal(order.tickets.length, 2);

  // 6. KDS & BDS Ticket Transitions (QUEUED -> PREPARING -> READY)
  for (const [station, tok] of [["KITCHEN", chef.token], ["BAR", bartender.token]]) {
    const qRes = await fetch(`${base}/api/production/queue?station=${station}`, {
      headers: { Authorization: `Bearer ${tok}` }
    });
    assert.equal(qRes.status, 200);
    const { tickets } = await qRes.json();
    const t = tickets.find(x => x.order_id === order.id);
    assert.ok(t, `Expected ${station} ticket for order ${order.id}`);

    for (const st of ["PREPARING", "READY"]) {
      const sRes = await fetch(`${base}/api/production/tickets/${t.id}/state`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ status: st })
      });
      assert.equal(sRes.status, 200);
    }
  }

  // 7. Bill Preview & Settlement (Cashier)
  const billRes = await fetch(`${base}/api/sessions/${session.id}/bill`, {
    headers: { Authorization: `Bearer ${cashier.token}` }
  });
  assert.equal(billRes.status, 200);
  const bill = await billRes.json();
  assert.ok(bill.taxResult.grandTotal > 0);

  const settleRes = await fetch(`${base}/api/sessions/${session.id}/settle`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cashier.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      idempotencyKey: `e2e-settle-${randomUUID()}`,
      entries: [{ paymentMethod: "UPI", amount: bill.taxResult.grandTotal, referenceNo: "E2E-UTR" }]
    })
  });
  assert.equal(settleRes.status, 201);
  const settled = await settleRes.json();
  assert.ok(settled.invoices.length >= 1);
  assert.equal(settled.payments[0].paymentMethod, "UPI");

  // 8. Cashier Report
  const repRes = await fetch(`${base}/api/reports/cashier`, {
    headers: { Authorization: `Bearer ${cashier.token}` }
  });
  assert.equal(repRes.status, 200);
  const rep = await repRes.json();
  assert.ok(rep.paymentsByMethod.length >= 1);

  console.log(`✔ LIVE POSTGRES E2E PASS: session=${session.id}, order=${order.id}, grandTotal=₹${bill.taxResult.grandTotal}, invoices=${settled.invoices.map(i => i.invoiceNumber).join(', ')}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  await database.close();
}
