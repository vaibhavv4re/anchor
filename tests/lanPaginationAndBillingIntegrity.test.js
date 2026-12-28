import test from "node:test";
import assert from "node:assert/strict";
import { listCollection } from "../server/src/services/collectionRouter.mjs";
import { computeSessionBillPreview } from "../server/src/services/billingService.mjs";
import { LanDataAdapter } from "../businessos/platform/data/adapters/lanDataAdapter.js";
import { kitchenMenuModel } from "../businessos/platform/kitchen/kitchenMenuModel.js";
import { offlineStore } from "../businessos/platform/offline_store/offlineStore.js";
import { canAccessCollection } from "../server/src/security/collectionPermissions.mjs";

test("LAN collection reads honour bounded page size and offset", async () => {
  let captured;
  const db = {
    async query(sql, params) {
      captured = { sql, params };
      return { rows: [{ id: "row-5" }, { id: "row-6" }] };
    }
  };
  const rows = await listCollection(db, "tenant-a", "attendance", { limit: 50, offset: 100 });
  assert.equal(rows.length, 2);
  assert.match(captured.sql, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(captured.params, ["tenant-a", 50, 100]);
});

test("LAN operational collection reads honour page size and offset", async () => {
  let captured;
  const db = {
    async query(sql, params) {
      captured = { sql, params };
      return { rows: [{ data: { id: "expense-3" } }] };
    }
  };
  const rows = await listCollection(db, "tenant-a", "expenses", { limit: 25, offset: 50 });
  assert.deepEqual(rows, [{ id: "expense-3" }]);
  assert.match(captured.sql, /LIMIT \$3 OFFSET \$4/);
  assert.deepEqual(captured.params, ["tenant-a", "expenses", 25, 50]);
});

function billingClient(line) {
  return {
    async query(sql) {
      if (sql.includes("FROM anchor_local_orders")) {
        return { rows: [{ id: "order-1", payload: { items: [line] } }] };
      }
      if (sql.includes("FROM anchor_local_menu_items")) return { rows: [] };
      if (sql.includes("FROM anchor_local_tax_configurations")) return { rows: [], rowCount: 0 };
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
}

test("bill preview rejects a missing line price instead of silently treating it as zero", async () => {
  await assert.rejects(
    computeSessionBillPreview(billingClient({ itemCode: "FOOD-1", quantity: 1 }), {
      tenantId: "tenant-a", sessionId: "session-a", includeServiceCharge: false
    }),
    error => error.code === "BILL_LINE_PRICE_INVALID" && error.status === 422
  );
});

test("bill preview rejects an unapproved explicit zero line price", async () => {
  await assert.rejects(
    computeSessionBillPreview(billingClient({ itemCode: "FOOD-1", quantity: 1, unitPrice: 0 }), {
      tenantId: "tenant-a", sessionId: "session-a", includeServiceCharge: false
    }),
    error => error.code === "BILL_LINE_ZERO_PRICE_UNCONFIRMED" && error.status === 422
  );
});

test("LAN adapter drains all pages for a collection read", async () => {
  const requested = [];
  const adapter = new LanDataAdapter({
    baseUrl: "http://lan.test",
    getToken: () => "test-token",
    fetch: async url => {
      requested.push(String(url));
      const page = new URL(String(url)).searchParams.get("page");
      const payload = page === "1"
        ? { items: [{ id: "one" }], hasMore: true }
        : { items: [{ id: "two" }], hasMore: false };
      return { ok: true, text: async () => JSON.stringify(payload) };
    }
  });
  const rows = await adapter.list("attendance");
  assert.deepEqual(rows.map(row => row.id), ["one", "two"]);
  assert.equal(requested.length, 2);
});

test("menu item reactivation preserves variant pricing and related metadata", () => {
  const item = {
    id: "bar-item-1",
    itemCode: "BAR-ITEM-1",
    itemName: "Test Spirit",
    category: "WHISKY",
    tenantId: "tenant-a",
    lifecycleStatus: "ARCHIVED",
    availabilityStatus: "PAUSED",
    routing: "BAR",
    taxProfile: "BAR_LIQUOR",
    variants: [{ id: "v30", name: "30 ml", sellingPrice: 120, sellingPriceAC: 125, sellingPriceNonAC: 115 }]
  };
  offlineStore.setCollection("kitchen_menu_items", [item]);
  const restored = kitchenMenuModel.restoreItem("bar-item-1");
  assert.equal(restored.lifecycleStatus, "ACTIVE");
  assert.equal(restored.data.lifecycleStatus, "ACTIVE");
  assert.equal(restored.availabilityStatus, "PAUSED");
  assert.equal(restored.variants[0].sellingPrice, 120);
  assert.equal(restored.variants[0].sellingPriceAC, 125);
  assert.equal(restored.variants[0].sellingPriceNonAC, 115);
  assert.equal(restored.taxProfile, "BAR_LIQUOR");
});

test("chef and bartender can create and update menu items through LAN RBAC", () => {
  for (const role of ["role-chef", "role-bartender"]) {
    assert.equal(canAccessCollection(role, "kitchen_menu_items", "POST").allowed, true);
    assert.equal(canAccessCollection(role, "kitchen_menu_items", "PATCH").allowed, true);
  }
  assert.equal(canAccessCollection("role-waiter", "kitchen_menu_items", "POST").allowed, false);
});

test("LAN menu hydration uses the full catalogue endpoint so archived items are available to workspace views", async () => {
  let requestedUrl = "";
  const adapter = new LanDataAdapter({
    baseUrl: "http://lan.test",
    getToken: () => "test-token",
    fetch: async url => {
      requestedUrl = String(url);
      return { ok: true, text: async () => JSON.stringify({ items: [{ id: "archived-1", lifecycle_status: "ARCHIVED" }], hasMore: false }) };
    }
  });
  const rows = await adapter.list("kitchen_menu_items");
  assert.match(requestedUrl, /\/api\/menu\/catalog\?/);
  assert.equal(rows[0].lifecycle_status, "ARCHIVED");
});

test("LAN menu lifecycle columns override stale embedded JSON status", () => {
  const adapter = new LanDataAdapter({ baseUrl: "http://lan.test", getToken: () => "test-token" });
  const item = adapter._normalizeRow({
    id: "menu-archived",
    lifecycle_status: "ARCHIVED",
    availability_status: "PAUSED",
    data: { lifecycleStatus: "ACTIVE", availabilityStatus: "AVAILABLE" }
  });
  assert.equal(item.lifecycleStatus, "ARCHIVED");
  assert.equal(item.availabilityStatus, "PAUSED");
});

test("new menu items await LAN persistence and roll back the local cache on rejection", async () => {
  const priorWindow = globalThis.window;
  const priorItems = [...(offlineStore.getCollection("kitchen_menu_items") || [])];
  let created = null;
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          async create(collection, record) {
            created = { collection, record };
            return record;
          }
        }
      }
    }
  };
  try {
    const saved = await kitchenMenuModel.saveItemAndSync({
      id: "bar-sync-test",
      itemCode: "BAR-SYNC-TEST",
      itemName: "Sync Test Drink",
      category: "WHISKY",
      routing: "BAR",
      productionArea: "BAR",
      tenantId: "tenant-a",
      variants: [{ id: "v30", name: "30 ml", sellingPrice: 100 }],
      replaceVariants: true
    });
    assert.equal(created.collection, "kitchen_menu_items");
    assert.equal(created.record.itemCode, "BAR-SYNC-TEST");
    assert.equal(saved.id, "bar-sync-test");
  } finally {
    offlineStore.setCollection("kitchen_menu_items", priorItems);
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  }

  const beforeFailure = [...(offlineStore.getCollection("kitchen_menu_items") || [])];
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          async create() { throw new Error("LAN_WRITE_REJECTED"); }
        }
      }
    }
  };
  try {
    await assert.rejects(
      kitchenMenuModel.saveItemAndSync({
        id: "bar-sync-fail",
        itemCode: "BAR-SYNC-FAIL",
        itemName: "Failed Sync Drink",
        category: "WHISKY",
        routing: "BAR",
        tenantId: "tenant-a"
      }),
      /LAN_WRITE_REJECTED/
    );
    assert.equal((offlineStore.getCollection("kitchen_menu_items") || []).some(item => item.id === "bar-sync-fail"), false);
  } finally {
    offlineStore.setCollection("kitchen_menu_items", beforeFailure);
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  }
});

test("archived item reactivation waits for LAN update and rolls back on failure", async () => {
  const priorWindow = globalThis.window;
  const priorItems = [...(offlineStore.getCollection("kitchen_menu_items") || [])];
  offlineStore.setCollection("kitchen_menu_items", [{
    id: "restore-sync-item",
    itemCode: "BAR-RESTORE-SYNC",
    itemName: "Restore Sync",
    category: "WHISKY",
    lifecycleStatus: "ARCHIVED",
    lifecycle_status: "ARCHIVED",
    availabilityStatus: "AVAILABLE",
    variants: [{ id: "v30", sellingPrice: 100 }]
  }]);
  let updated = null;
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          async update(collection, id, record) {
            updated = { collection, id, record };
            return record;
          }
        }
      }
    }
  };
  try {
    const item = await kitchenMenuModel.restoreItemAndSync("restore-sync-item");
    assert.equal(updated.collection, "kitchen_menu_items");
    assert.equal(updated.id, "BAR-RESTORE-SYNC");
    assert.equal(item.lifecycleStatus, "ACTIVE");
  } finally {
    offlineStore.setCollection("kitchen_menu_items", priorItems);
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  }

  const rollbackItems = [...(offlineStore.getCollection("kitchen_menu_items") || [])];
  offlineStore.setCollection("kitchen_menu_items", [{
    id: "restore-fail-item",
    itemCode: "BAR-RESTORE-FAIL",
    lifecycleStatus: "ARCHIVED",
    availabilityStatus: "AVAILABLE"
  }]);
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          async update() { throw new Error("LAN_UPDATE_REJECTED"); }
        }
      }
    }
  };
  try {
    await assert.rejects(kitchenMenuModel.restoreItemAndSync("restore-fail-item"), /LAN_UPDATE_REJECTED/);
    assert.equal(offlineStore.getCollection("kitchen_menu_items")[0].lifecycleStatus, "ARCHIVED");
  } finally {
    offlineStore.setCollection("kitchen_menu_items", rollbackItems);
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  }
});

test("LAN adapter drains register transaction pages independently", async () => {
  const requested = [];
  const adapter = new LanDataAdapter({
    baseUrl: "http://lan.test",
    getToken: () => "test-token",
    fetch: async url => {
      requested.push(String(url));
      const page = new URL(String(url)).searchParams.get("page");
      return {
        ok: true,
        text: async () => JSON.stringify({
          cashRegisters: [],
          registerTransactions: [{ id: page === "1" ? "txn-1" : "txn-2" }],
          hasMore: { cashRegisters: false, registerTransactions: page === "1" }
        })
      };
    }
  });
  const rows = await adapter.list("register_transactions");
  assert.deepEqual(rows.map(row => row.id), ["txn-1", "txn-2"]);
  assert.equal(requested.length, 2);
});
