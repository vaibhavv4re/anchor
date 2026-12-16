import assert from "node:assert/strict";
import { createHttpServer } from "../../server/src/server.mjs";

async function apiReq(baseUrl, method, path, { token = null, body = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {})
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function loginApi(baseUrl, pin) {
  const res = await apiReq(baseUrl, "POST", "/api/auth/login", { body: { pin } });
  assert.equal(res.status, 200);
  return res.data.token;
}

async function readSseFrames(url, { headers = {}, maxFrames = 5, timeoutMs = 4000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const frames = [];
  let status = 0;
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    status = res.status;
    if (!res.ok) return { status, frames };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (frames.length < maxFrames) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 2);
        if (!raw || raw.startsWith(":")) continue;
        const lines = raw.split("\n");
        let id = null;
        let event = "message";
        let data = null;
        for (const l of lines) {
          if (l.startsWith("id:")) id = Number(l.slice(3).trim());
          else if (l.startsWith("event:")) event = l.slice(6).trim();
          else if (l.startsWith("data:")) {
            try { data = JSON.parse(l.slice(5).trim()); } catch { data = l.slice(5).trim(); }
          }
        }
        frames.push({ id, event, data });
        if (frames.length >= maxFrames) {
          ac.abort();
          break;
        }
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") throw err;
  } finally {
    clearTimeout(timer);
  }
  return { status, frames };
}

export async function runSuite6Realtime({ env, seeded, browserPool }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tables, tenantId, printAgent } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokCapA = await loginApi(baseUrl, staff.captainA.pin);
  const tokChef = await loginApi(baseUrl, staff.chef.pin);
  const tokBar = await loginApi(baseUrl, staff.bartender.pin);
  const tokManager = await loginApi(baseUrl, staff.manager.pin);

  const capBPage = browserPool.pages.get("captainB");
  await capBPage.click('#cap-tabs [data-tab="floor"]');

  // 1. Live SSE delivery across independent browser contexts
  const table12 = tables[11]; // T-12
  step(`Open ${table12.code} and verify live SSE floor update in Captain B browser`);
  const s12 = await apiReq(baseUrl, "POST", "/api/sessions", { token: tokCapA, body: { tableId: table12.id, guestCount: 2 } });
  assert.equal(s12.status, 201);
  const sess12Id = s12.data.session.id;
  await capBPage.waitForSelector(`#floor-grid [data-table="${table12.id}"].active`, { timeout: 10000 });

  // 2. Stream ticket security: unauthenticated, invalid, single-use replay, and device scope
  step("Verify stream ticket security (401 unauthenticated/invalid/reuse, 403 device scope)");
  assert.equal((await fetch(`${baseUrl}/api/events/stream`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/events/stream?ticket=invalid_ticket_xyz`)).status, 401);

  const devAuth = await apiReq(baseUrl, "POST", "/api/print-agents/auth", {
    body: { deviceId: printAgent.deviceId, deviceSecret: printAgent.deviceSecret, agentVersion: "1.0.0" }
  });
  assert.equal(devAuth.status, 200);
  assert.equal((await apiReq(baseUrl, "POST", "/api/events/ticket", { token: devAuth.data.token })).status, 403);

  const tkt1 = await apiReq(baseUrl, "POST", "/api/events/ticket", { token: tokManager });
  assert.equal(tkt1.status, 201);
  const firstConnect = await readSseFrames(`${baseUrl}/api/events/stream?ticket=${encodeURIComponent(tkt1.data.ticket)}`, { maxFrames: 1, timeoutMs: 2000 });
  assert.equal(firstConnect.status, 200);
  assert.equal(firstConnect.frames[0]?.event, "connected");
  // Reusing the same single-use ticket must be rejected
  assert.equal((await fetch(`${baseUrl}/api/events/stream?ticket=${encodeURIComponent(tkt1.data.ticket)}`)).status, 401);

  // 3. Durable SSE replay across disconnect + strict ordering + cross-tenant isolation
  step("Generate events while disconnected, then replay in order via Last-Event-ID");
  const maxBeforeRes = await db.query("SELECT COALESCE(MAX(seq), 0)::bigint AS seq FROM anchor_local_realtime_events WHERE tenant_id = $1", [tenantId]);
  const lastSeqBefore = Number(maxBeforeRes.rows[0].seq);

  // Also insert an event for another tenant -> must NEVER leak to tenantId's stream
  await db.query(
    "INSERT INTO anchor_local_realtime_events (tenant_id, event_type, payload) VALUES ('tenant_other_r6', 'OTHER_TENANT_EVT', '{\"secret\":true}'::jsonb)"
  );

  const o12 = await apiReq(baseUrl, "POST", "/api/orders", {
    token: tokCapA,
    body: {
      sessionId: sess12Id,
      idempotencyKey: `s6_o12_${runId}`,
      items: [{ itemCode: "FOOD-PANEER", quantity: 1 }, { itemCode: "BAR-MALT", variantId: "v30", quantity: 1 }]
    }
  });
  assert.equal(o12.status, 201);
  const kot12 = o12.data.order.tickets.find((t) => t.station === "KITCHEN");
  const bot12 = o12.data.order.tickets.find((t) => t.station === "BAR");
  await apiReq(baseUrl, "PATCH", `/api/tickets/${kot12.id}`, { token: tokChef, body: { status: "PREPARING" } });
  await apiReq(baseUrl, "PATCH", `/api/tickets/${bot12.id}`, { token: tokBar, body: { status: "PREPARING" } });

  // Wait briefly for serialized realtime DB persistence chain
  await new Promise((r) => setTimeout(r, 150));

  const tkt2 = await apiReq(baseUrl, "POST", "/api/events/ticket", { token: tokManager });
  const replay = await readSseFrames(
    `${baseUrl}/api/events/stream?ticket=${encodeURIComponent(tkt2.data.ticket)}`,
    { headers: { "Last-Event-ID": String(lastSeqBefore) }, maxFrames: 6, timeoutMs: 2500 }
  );
  assert.equal(replay.status, 200);
  const replayedEvents = replay.frames.filter((f) => f.event !== "connected");
  assert.ok(replayedEvents.length >= 3, `Expected >=3 replayed events, got ${replayedEvents.length}`);
  assert.equal(replayedEvents.some((f) => f.event === "OTHER_TENANT_EVT"), false, "Cross-tenant SSE leakage!");
  for (let i = 1; i < replayedEvents.length; i++) {
    assert.ok(replayedEvents[i].id > replayedEvents[i - 1].id, "Replayed SSE events out of order or duplicated!");
  }

  // 4. Server restart durability: start serverA -> emit/persist -> close serverA -> start serverB -> replay
  step("Simulate server restart (serverA -> serverB) and verify durable SSE replay recovers missed events");
  const srvA = createHttpServer({ database: db });
  await new Promise((resolve) => srvA.listen(0, "127.0.0.1", resolve));
  const urlA = `http://127.0.0.1:${srvA.address().port}`;
  const tkt3a = await apiReq(urlA, "POST", "/api/events/ticket", { token: tokManager });
  assert.equal(tkt3a.status, 201);
  srvA.closeAllConnections?.();
  await new Promise((resolve) => srvA.close(() => resolve()));

  const srvB = createHttpServer({ database: db });
  await new Promise((resolve) => srvB.listen(0, "127.0.0.1", resolve));
  try {
    const urlB = `http://127.0.0.1:${srvB.address().port}`;
    const tkt3b = await apiReq(urlB, "POST", "/api/events/ticket", { token: tokManager });
    const afterRestart = await readSseFrames(
      `${urlB}/api/events/stream?ticket=${encodeURIComponent(tkt3b.data.ticket)}`,
      { headers: { "Last-Event-ID": String(lastSeqBefore) }, maxFrames: 5, timeoutMs: 2500 }
    );
    assert.equal(afterRestart.status, 200);
    assert.ok(afterRestart.frames.filter((f) => f.event !== "connected").length >= 3, "Events lost across server restart!");

    // 5. Retention gap -> RESYNC_REQUIRED
    step("Prune older tenant events and verify Last-Event-ID triggers RESYNC_REQUIRED");
    const firstReplayedId = replayedEvents[0].id;
    await db.query("DELETE FROM anchor_local_realtime_events WHERE tenant_id = $1 AND seq <= $2", [tenantId, firstReplayedId]);
    const tkt4 = await apiReq(urlB, "POST", "/api/events/ticket", { token: tokManager });
    const resync = await readSseFrames(
      `${urlB}/api/events/stream?ticket=${encodeURIComponent(tkt4.data.ticket)}`,
      { headers: { "Last-Event-ID": String(firstReplayedId) }, maxFrames: 3, timeoutMs: 2000 }
    );
    assert.ok(resync.frames.some((f) => f.event === "RESYNC_REQUIRED"), "Expected RESYNC_REQUIRED on pruned event cursor!");

    return {
      name: "suite6-realtime",
      status: "PASSED",
      sequence,
      metrics: {
        replayedEventsCount: replayedEvents.length,
        postRestartReplayCount: afterRestart.frames.filter((f) => f.event !== "connected").length,
        resyncRequiredTriggered: true,
        crossTenantLeakage: false
      }
    };
  } finally {
    srvB.closeAllConnections?.();
    await new Promise((resolve) => srvB.close(() => resolve()));
  }
}
