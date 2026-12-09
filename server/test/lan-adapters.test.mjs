import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { LanDataAdapter } from "../../businessos/platform/data/adapters/lanDataAdapter.js";
import { LanRealtimeClient } from "../../businessos/platform/realtime/lanRealtimeClient.js";

test("LanDataAdapter routes list/create/update to local /api/* with Bearer token and never hits Supabase", async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith("/api/floor")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ areas: [{ id: "a1" }], tables: [{ id: "t1" }], sessions: [] }) };
    }
    if (url.endsWith("/api/orders")) {
      return { ok: true, status: 201, text: async () => JSON.stringify({ order: { id: "ord-1" } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };

  const adapter = new LanDataAdapter({
    baseUrl: "http://127.0.0.1:4100",
    fetch: mockFetch,
    getToken: () => "lan-tok-123"
  });

  const areas = await adapter.list("dining_areas", "tenant_h0qc7wf");
  assert.deepEqual(areas, [{ id: "a1" }]);
  assert.equal(calls[0].url, "http://127.0.0.1:4100/api/floor");
  assert.equal(calls[0].opts.headers.Authorization, "Bearer lan-tok-123");

  const order = await adapter.create("orders", {
    sessionId: "sess-1",
    idempotencyKey: "idem-12345678",
    items: [{ itemCode: "MENU-1", quantity: 1 }]
  });
  assert.equal(order.id, "ord-1");
  assert.ok(!calls.some(c => c.url.includes("supabase")));
});

test("LanRealtimeClient connects to /api/events/stream and forwards SSE events to eventBus", () => {
  const published = [];
  let createdUrl = null;
  class FakeEventSource extends EventEmitter {
    constructor(url) {
      super();
      createdUrl = url;
    }
    addEventListener(type, fn) { this.on(type, fn); }
    close() { this.closed = true; }
  }

  let latestEs = null;
  const client = new LanRealtimeClient({
    baseUrl: "http://127.0.0.1:4100",
    getToken: () => "lan-tok-xyz",
    eventBus: { publish: (ev, payload) => published.push({ ev, payload }) },
    EventSource: class extends FakeEventSource {
      constructor(u) { super(u); latestEs = this; }
    }
  });

  assert.equal(client.connect(), true);
  assert.equal(createdUrl, "http://127.0.0.1:4100/api/events/stream?token=lan-tok-xyz");

  latestEs.emit("connected");
  assert.equal(client.connected, true);

  latestEs.emit("ORDER_CONFIRMED", { data: JSON.stringify({ payload: { orderId: "ord-9" } }) });
  assert.equal(published.length, 1);
  assert.equal(published[0].ev, "lan:realtime_event");
  assert.equal(published[0].payload.eventType, "ORDER_CONFIRMED");

  client.disconnect();
  assert.equal(client.connected, false);
});
