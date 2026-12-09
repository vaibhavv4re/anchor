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
