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

test("LanDataAdapter getCollection normalizes rows and routes staff/employee CRUD to /api/staff", async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.endsWith("/api/staff") && opts.method === "GET") {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          employees: [{ id: "emp-1", tenant_id: "t1", identity_id: "id-1", name: "Ritesh", role_id: "role-inventory", workspace_default: "inventory", status: "ACTIVE" }],
          identities: [{ id: "id-1", tenant_id: "t1", employee_id: "emp-1", status: "ACTIVE" }],
          roles: []
        })
      };
    }
    if (url.endsWith("/api/staff") && opts.method === "POST") {
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({
          employee: { id: "emp-2", tenant_id: "t1", identity_id: "id-2", name: "Asha", role_id: "role-waiter", workspace_default: "waiter", status: "ACTIVE" }
        })
      };
    }
    if (url.endsWith("/api/staff/emp-2") && opts.method === "PATCH") {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          employee: { id: "emp-2", tenant_id: "t1", identity_id: "id-2", name: "Asha Updated", role_id: "role-captain", workspace_default: "waiter", status: "ACTIVE" }
        })
      };
    }
    if (url.endsWith("/api/staff/emp-2") && opts.method === "DELETE") {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, id: "emp-2", status: "ARCHIVED" }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({}) };
  };

  const adapter = new LanDataAdapter({
    baseUrl: "http://127.0.0.1:4100",
    fetch: mockFetch,
    getToken: () => "lan-tok-staff"
  });

  const empRes = await adapter.getCollection("employees", "t1");
  assert.equal(empRes.success, true);
  assert.equal(empRes.data[0].identityId, "id-1");
  assert.equal(empRes.data[0].roleId, "role-inventory");

  await adapter.create("identities", { id: "id-2", pin_hash: "a".repeat(64) });
  const created = await adapter.create("employees", { id: "emp-2", identityId: "id-2", name: "Asha", roleId: "role-waiter" });
  assert.equal(created.name, "Asha");
  assert.equal(calls.find(c => c.method === "POST").body.pinHash, "a".repeat(64));

  const updated = await adapter.update("employees", "emp-2", { name: "Asha Updated", roleId: "role-captain" });
  assert.equal(updated.roleId, "role-captain");

  const deleted = await adapter.delete("employees", "emp-2");
  assert.equal(deleted.deleted, true);
});

test("DataGateway in lanAuthoritative mode writes DB-first and rejects without local cache masking on error", async () => {
  const { DataGateway } = await import("../../businessos/platform/data/dataGateway.js");
  const { platformEventBus, PlatformEventTypes } = await import("../../businessos/platform/events/platformEvents.js");

  const localRows = [];
  const localAdapter = {
    getCollection: () => [...localRows],
    getById: (_col, id) => localRows.find(r => r.id === id) || null,
    create: (_col, r) => { localRows.push(r); return r; },
    update: (_col, id, patch) => {
      const idx = localRows.findIndex(r => r.id === id);
      if (idx >= 0) localRows[idx] = { ...localRows[idx], ...patch };
      return patch;
    },
    delete: () => true
  };

  const notifications = [];
  const unsub = platformEventBus.subscribe(PlatformEventTypes.NOTIFICATION_EMITTED, (env) => {
    notifications.push(env.payload || env);
  });

  const failingGateway = new DataGateway({
    lanAuthoritative: true,
    isOnline: true,
    localAdapter,
    cloudAdapter: {
      create: async () => { throw new Error("DB_CONSTRAINT_ERROR"); },
      update: async () => { throw new Error("ORDER_NOT_FOUND"); },
      delete: async () => { throw new Error("FORBIDDEN"); }
    }
  });

  await assert.rejects(() => failingGateway.create("orders", { id: "ord-bad" }), /DB_CONSTRAINT_ERROR/);
  assert.equal(localRows.length, 0);
  assert.equal(notifications.some(n => n.type === "error" && n.message.includes("DB_CONSTRAINT_ERROR")), true);
  unsub();
});

test("DataGateway in lanAuthoritative mode replaces stale local rows when PostgreSQL returns empty []", async () => {
  const { DataGateway } = await import("../../businessos/platform/data/dataGateway.js");

  let store = [{ id: "sess-closed", tableCode: "D-08", status: "BILL_GENERATED" }];
  const localAdapter = {
    getCollection: () => [...store],
    setCollection: (_col, next) => { store = [...next]; }
  };

  const gw = new DataGateway({
    lanAuthoritative: true,
    isOnline: true,
    localAdapter,
    cloudAdapter: {
      getCollection: async () => ({ success: true, data: [] })
    }
  });

  const rows = await gw.getCollection("table_sessions", "tenant_h0qc7wf");
  assert.deepEqual(rows, []);
  assert.deepEqual(store, []);
});

test("LanDataAdapter routes Slice A/B/C collections to /api/collections/:name", async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method });
    if (opts.method === "GET") return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: "rec-1", status: "OPEN" }] }) };
    return { ok: true, status: 201, text: async () => JSON.stringify({ item: { id: "rec-1", status: "OPEN" } }) };
  };
  const adapter = new LanDataAdapter({ baseUrl: "http://127.0.0.1:4100", fetch: mockFetch, getToken: () => "tok" });
  for (const col of ["cancellation_requests", "shift_registers", "purchase_orders", "system_config", "retail_products"]) {
    const listRes = await adapter.getCollection(col, "t1");
    assert.equal(listRes.success, true);
    assert.equal(listRes.data[0].id, "rec-1");
    await adapter.create(col, { id: "rec-1" });
    await adapter.update(col, "rec-1", { status: "CLOSED" });
  }
  assert.ok(calls.some(c => c.url.endsWith("/api/collections/cancellation_requests") && c.method === "POST"));
  assert.ok(calls.some(c => c.url.endsWith("/api/collections/shift_registers/rec-1") && c.method === "PATCH"));
});

test("DataGateway in lanAuthoritative mode reconciles collection from PostgreSQL after failed write", async () => {
  const { DataGateway } = await import("../../businessos/platform/data/dataGateway.js");
  const { offlineStore } = await import("../../businessos/platform/offline_store/offlineStore.js");
  const { platformEventBus } = await import("../../businessos/platform/events/platformEvents.js");

  // Simulate an optimistic local write before the DB call fails
  offlineStore.setCollection("bill_revisions", [{ id: "rev-1", paymentStatus: "PAID" }]);

  let dataChangedCount = 0;
  const unsub = platformEventBus.subscribe("data:changed", (evt) => {
    const data = evt?.payload || evt;
    if (data && data.source === "lan-write-failure-reconcile" && data.collection === "bill_revisions") {
      dataChangedCount++;
    }
  });

  const gw = new DataGateway({
    lanAuthoritative: true,
    isOnline: true,
    localAdapter: {
      create: () => {},
      update: () => {},
      delete: () => {}
    },
    cloudAdapter: {
      update: async () => { throw new Error("PG_CONSTRAINT_ERROR"); },
      getCollection: async () => ({ success: true, data: [{ id: "rev-1", paymentStatus: "UNPAID" }] })
    }
  });

  await assert.rejects(
    () => gw.updateWithStatus("bill_revisions", "rev-1", { paymentStatus: "PAID", tenantId: "tenant_h0qc7wf" }),
    /PG_CONSTRAINT_ERROR/
  );
  // Wait for async reconciliation microtasks
  await new Promise((r) => setTimeout(r, 25));

  const after = offlineStore.getCollection("bill_revisions");
  assert.equal(after[0].paymentStatus, "UNPAID");
  assert.equal(dataChangedCount, 1);
  unsub();
});

test("LanDataAdapter._normalizeRow preserves waiter_id and waiter_name for table_sessions", () => {
  const adapter = new LanDataAdapter({ baseUrl: "http://127.0.0.1:4100" });
  const normalized = adapter._normalizeRow({
    id: "sess_1",
    table_id: "tbl_1",
    table_code: "A-03",
    waiter_id: "emp_dxi8hrt",
    waiter_name: "Captain 2",
    status: "BILL_GENERATED"
  });
  assert.equal(normalized.assignedWaiterId, "emp_dxi8hrt");
  assert.equal(normalized.waiterId, "emp_dxi8hrt");
  assert.equal(normalized.waiterName, "Captain 2");
});

test("LanDataAdapter._normalizeRow preserves snake_case recipe and recipe_ingredient fields", () => {
  const adapter = new LanDataAdapter({ baseUrl: "http://127.0.0.1:4100" });
  const rec = adapter._normalizeRow({
    id: "rcp-1",
    menu_item_id: "menu-1",
    recipe_code: "RCP-1",
    recipe_name: "Test Curry",
    yield_quantity: "2",
    yield_uom: "PORTION",
    portion_count: "2"
  });
  assert.equal(rec.menuItemId, "menu-1");
  assert.equal(rec.recipeCode, "RCP-1");
  assert.equal(rec.recipeName, "Test Curry");
  assert.equal(rec.yieldQuantity, 2);
  assert.equal(rec.portionCount, 2);

  const ing = adapter._normalizeRow({
    id: "ri-1",
    recipe_id: "rcp-1",
    inventory_item_code: "KIT001",
    inventory_item_name: "Onion",
    recipe_wastage_percent: "5",
    unit_cost_snapshot: "40"
  });
  assert.equal(ing.recipeId, "rcp-1");
  assert.equal(ing.inventoryItemCode, "KIT001");
  assert.equal(ing.inventoryItemName, "Onion");
  assert.equal(ing.recipeWastagePercent, 5);
  assert.equal(ing.unitCost, 40);
});
