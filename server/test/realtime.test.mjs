import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRealtimeHub } from "../src/realtime.mjs";

test("realtimeHub subscribes, publishes tenant-isolated SSE frames, and cleans up on close", () => {
  const hub = createRealtimeHub({ heartbeatMs: 60000 });
  const mkRes = () => {
    const res = new EventEmitter();
    res.writableEnded = false;
    res.chunks = [];
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.write = (chunk) => { res.chunks.push(chunk); };
    return res;
  };

  const r1 = mkRes();
  const r2 = mkRes();
  hub.subscribe("tenant-a", "staff-1", r1);
  hub.subscribe("tenant-b", "staff-2", r2);

  assert.equal(hub.clientCount(), 2);
  assert.equal(hub.clientCount("tenant-a"), 1);

  const sent = hub.publish("tenant-a", "ORDER_CONFIRMED", { orderId: "ord-1" });
  assert.equal(sent, 1);
  assert.ok(r1.chunks.some(c => c.includes("event: ORDER_CONFIRMED") && c.includes("ord-1")));
  assert.equal(r2.chunks.filter(c => c.includes("ORDER_CONFIRMED")).length, 0);

  r1.emit("close");
  assert.equal(hub.clientCount("tenant-a"), 0);
  assert.equal(hub.clientCount(), 1);
});


test("publishAsync surfaces persistence failures and the serialized queue recovers", async () => {
  let insertCalls = 0;
  const db = {
    async query(sql) {
      if (!sql.includes("INSERT INTO anchor_local_realtime_events")) throw new Error("Unexpected query");
      insertCalls += 1;
      if (insertCalls === 1) throw new Error("temporary database outage");
      return { rows: [{ seq: 42, occurred_at: new Date("2026-12-27T00:00:00.000Z") }] };
    }
  };
  const hub = createRealtimeHub({ database: db, heartbeatMs: 60000 });
  const res = new EventEmitter();
  res.writableEnded = false;
  res.chunks = [];
  res.writeHead = () => {};
  res.write = (chunk) => { res.chunks.push(String(chunk)); };

  hub.subscribe("tenant-a", "staff-1", res);
  await assert.rejects(
    hub.publishAsync("tenant-a", "FLOOR_UPDATED", { action: "SEATED" }),
    /temporary database outage/
  );
  const published = await hub.publishAsync("tenant-a", "FLOOR_UPDATED", { action: "SEATED" });
  assert.equal(published.seq, 42);
  assert.equal(published.sent, 1);
  assert.ok(res.chunks.some((chunk) => chunk.includes("event: FLOOR_UPDATED") && chunk.includes("SEATED")));
  res.emit("close");
});

test("SSE replay database failure emits RESYNC_REQUIRED so clients can fetch authoritative state", async () => {
  const db = {
    async query() {
      throw new Error("replay database unavailable");
    }
  };
  const hub = createRealtimeHub({ database: db, heartbeatMs: 60000 });
  const res = new EventEmitter();
  res.writableEnded = false;
  res.chunks = [];
  res.writeHead = () => {};
  res.write = (chunk) => { res.chunks.push(String(chunk)); };

  await hub.subscribe("tenant-a", "staff-1", res, { lastEventId: 7 });
  const output = res.chunks.join("");
  assert.ok(output.includes("event: RESYNC_REQUIRED"));
  assert.ok(output.includes("REPLAY_FAILED"));
  res.emit("close");
});
