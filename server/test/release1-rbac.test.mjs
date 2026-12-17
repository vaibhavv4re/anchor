import test from "node:test";
import assert from "node:assert/strict";
import { createHttpServer } from "../src/server.mjs";
import { SUPPORTED_COLLECTIONS } from "../src/services/collectionRouter.mjs";
import { COLLECTION_PERMISSIONS, canAccessCollection } from "../src/security/collectionPermissions.mjs";

function createMockDb(roleId = "role-waiter", overrides = {}) {
  const actorRow = {
    session_id: "sess_test",
    tenant_id: "tenant_h0qc7wf",
    staff_id: "staff_test",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    name: "Test Staff",
    role_id: roleId,
    workspace: "floor"
  };

  const queryHandler = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes("FROM anchor_local_sessions s JOIN anchor_local_staff")) {
      return { rowCount: 1, rows: [actorRow] };
    }
    if (overrides.query) {
      const res = await overrides.query(s, params);
      if (res) return res;
    }
    if (s.includes("INSERT INTO anchor_local_operational_records")) {
      return { rowCount: 1, rows: [] };
    }
    if (s.includes("INSERT INTO anchor_audit_events")) {
      return { rowCount: 1, rows: [] };
    }
    if (s.includes("FROM anchor_local_operational_records")) {
      return { rowCount: 0, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  };

  return {
    ping: async () => true,
    query: queryHandler,
    transaction: async (fn) => fn({ query: queryHandler })
  };
}

async function startTestServer(t, db) {
  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

test("every supported collection has an explicit RBAC policy", () => {
  for (const name of SUPPORTED_COLLECTIONS) {
    assert.ok(COLLECTION_PERMISSIONS[name], `Missing RBAC policy for collection: ${name}`);
    for (const action of ["read", "create", "update", "delete"]) {
      assert.ok(Array.isArray(COLLECTION_PERMISSIONS[name][action]), `Missing ${action} roles for ${name}`);
    }
  }
  assert.equal(canAccessCollection("role-waiter", "unknown_collection", "GET").allowed, false);
  assert.equal(canAccessCollection("role-admin", "stock_adjustments", "TRACE").allowed, false);
});

test("collection API enforces RBAC: waiter cannot mutate stock, expenses, retail, or devices", async (t) => {
  const baseUrl = await startTestServer(t, createMockDb("role-waiter"));
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

  for (const col of ["stock_adjustments", "stock_transfers", "purchase_orders", "expenses", "retail_sales", "devices"]) {
    const res = await fetch(`${baseUrl}/api/collections/${col}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "x1" })
    });
    assert.equal(res.status, 403, `Expected 403 for waiter POST /api/collections/${col}, got ${res.status}`);
  }

  const menuRead = await fetch(`${baseUrl}/api/collections/kitchen_menu_items`, { headers });
  assert.notEqual(menuRead.status, 403);

  const menuDelete = await fetch(`${baseUrl}/api/collections/kitchen_menu_items/item_1`, {
    method: "DELETE",
    headers
  });
  assert.equal(menuDelete.status, 403);
});

test("collection API allows inventory role to post stock_adjustments but blocks retail_sales", async (t) => {
  const baseUrl = await startTestServer(t, createMockDb("role-inventory"));
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

  const okRes = await fetch(`${baseUrl}/api/collections/stock_adjustments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: "adj_1", reason: "audit" })
  });
  assert.equal(okRes.status, 201);

  const deniedRes = await fetch(`${baseUrl}/api/collections/retail_sales`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: "sale_1" })
  });
  assert.equal(deniedRes.status, 403);
});

test("PATCH /api/tickets/:id enforces production role and state machine", async (t) => {
  const mockTicket = {
    id: "tkt_1",
    order_id: "ord_1",
    station: "KITCHEN",
    status: "QUEUED",
    payload: { id: "tkt_1", items: [] }
  };

  const waiterUrl = await startTestServer(t, createMockDb("role-waiter", {
    query: async (sql) => {
      if (sql.includes("FROM anchor_local_tickets")) return { rowCount: 1, rows: [mockTicket] };
      return null;
    }
  }));

  const waiterReady = await fetch(`${waiterUrl}/api/tickets/tkt_1`, {
    method: "PATCH",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ status: "READY" })
  });
  assert.equal(waiterReady.status, 403);

  const chefUrl = await startTestServer(t, createMockDb("role-chef", {
    query: async (sql) => {
      if (sql.includes("FROM anchor_local_tickets")) return { rowCount: 1, rows: [mockTicket] };
      return null;
    }
  }));

  const chefJump = await fetch(`${chefUrl}/api/tickets/tkt_1`, {
    method: "PATCH",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ status: "SERVED" })
  });
  assert.equal(chefJump.status, 409);
});

test("PATCH /api/sessions/:id blocks direct PAID status and closing unpaid sessions", async (t) => {
  const mockSession = {
    id: "sess_1",
    tenant_id: "tenant_h0qc7wf",
    status: "OPEN",
    bill_status: "UNBILLED",
    guest_count: 2,
    data: {}
  };

  const baseUrl = await startTestServer(t, createMockDb("role-waiter", {
    query: async (sql) => {
      if (sql.includes("FROM anchor_local_table_sessions")) return { rowCount: 1, rows: [mockSession] };
      if (sql.includes("FROM anchor_local_orders")) return { rowCount: 1, rows: [{ cnt: 1 }] };
      return null;
    }
  }));
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };

  const payBypass = await fetch(`${baseUrl}/api/sessions/sess_1`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ billStatus: "PAID" })
  });
  assert.equal(payBypass.status, 403);

  const closeUnpaid = await fetch(`${baseUrl}/api/sessions/sess_1`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "CLOSED" })
  });
  assert.equal(closeUnpaid.status, 409);
});

test("unknown roles fail closed and ticket READY transition rolls back if inventory consumption fails", async (t) => {
  assert.equal(canAccessCollection("role-unknown", "kitchen_menu_items", "GET").allowed, false);
  assert.equal(canAccessCollection("", "stock_adjustments", "POST").allowed, false);

  let committedStatus = "PREPARING";
  let txStatus = committedStatus;
  const mockTicket = {
    id: "tkt_rb",
    order_id: "ord_rb",
    station: "BAR",
    status: "PREPARING",
    payload: { id: "tkt_rb", items: [{ id: "li_1", itemCode: "BAR001", quantity: 1 }] }
  };

  const db = {
    ping: async () => true,
    query: async (sql, params = []) => {
      const s = String(sql);
      if (s.includes("FROM anchor_local_sessions s JOIN anchor_local_staff")) {
        return {
          rowCount: 1,
          rows: [{
            session_id: "sess_chef",
            tenant_id: "tenant_h0qc7wf",
            staff_id: "staff_bar",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            name: "Bartender",
            role_id: "role-bartender",
            workspace: "bar"
          }]
        };
      }
      return { rowCount: 0, rows: [] };
    },
    transaction: async (fn) => {
      txStatus = committedStatus;
      try {
        const result = await fn({
          query: async (sql, params = []) => {
            const s = String(sql);
            if (s.includes("FROM anchor_local_tickets")) {
              return { rowCount: 1, rows: [{ ...mockTicket, status: txStatus }] };
            }
            if (s.includes("UPDATE anchor_local_tickets")) {
              txStatus = params[0];
              return { rowCount: 1, rows: [] };
            }
            if (s.includes("INSERT INTO anchor_audit_events")) {
              return { rowCount: 1, rows: [] };
            }
            if (s.includes("FROM anchor_local_menu_items")) {
              throw new Error("SIMULATED_INVENTORY_TX_FAILURE");
            }
            return { rowCount: 0, rows: [] };
          }
        });
        committedStatus = txStatus;
        return result;
      } catch (err) {
        txStatus = committedStatus;
        throw err;
      }
    }
  };

  const baseUrl = await startTestServer(t, db);
  const res = await fetch(`${baseUrl}/api/production/tickets/tkt_rb/state`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ status: "READY" })
  });
  assert.equal(res.status, 500);
  assert.equal(committedStatus, "PREPARING");
});

test("Waiter can close empty UNBILLED session even when billStatus:'UNBILLED' is echoed in PATCH body", async (t) => {
  let queriedOrderStatusCol = false;
  const db = {
    ping: async () => true,
    query: async (sql) => {
      if (String(sql).includes("FROM anchor_local_sessions")) {
        return { rowCount: 1, rows: [{ id: "sess_w", tenant_id: "tenant_h0qc7wf", staff_id: "emp_w", role_id: "role-waiter", name: "Waiter 1", workspace: "waiter" }] };
      }
      return { rowCount: 0, rows: [] };
    },
    transaction: async (fn) => fn({
      query: async (sql) => {
        const s = String(sql);
        if (s.includes("FROM anchor_local_table_sessions")) {
          return { rowCount: 1, rows: [{ id: "ts_empty", tenant_id: "tenant_h0qc7wf", status: "GUESTS_SEATED", bill_status: "UNBILLED", guest_count: 2, data: {} }] };
        }
        if (s.includes("FROM anchor_local_orders")) {
          assert.ok(s.includes("order_status"), "must query order_status, not status");
          queriedOrderStatusCol = true;
          return { rowCount: 1, rows: [{ cnt: 0 }] };
        }
        if (s.includes("UPDATE anchor_local_table_sessions")) {
          return { rowCount: 1, rows: [{ id: "ts_empty", status: "CLOSED", bill_status: "UNBILLED" }] };
        }
        return { rowCount: 0, rows: [] };
      }
    })
  };

  const baseUrl = await startTestServer(t, db);
  const res = await fetch(`${baseUrl}/api/sessions/ts_empty`, {
    method: "PATCH",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ status: "CLOSED", billStatus: "UNBILLED" })
  });
  assert.equal(res.status, 200);
  assert.equal(queriedOrderStatusCol, true);
  const body = await res.json();
  assert.equal(body.session.status, "CLOSED");
});

test("Cancelling all queued lines in an order marks order_status='CANCELLED' and cancels queued ticket", async (t) => {
  let updatedOrderStatus = null;
  let cancelledTicket = false;
  const db = {
    ping: async () => true,
    query: async (sql) => {
      if (String(sql).includes("FROM anchor_local_sessions")) {
        return { rowCount: 1, rows: [{ id: "sess_w", tenant_id: "tenant_h0qc7wf", staff_id: "emp_w", role_id: "role-waiter", name: "Waiter 1", workspace: "waiter" }] };
      }
      return { rowCount: 0, rows: [] };
    },
    transaction: async (fn) => fn({
      query: async (sql, params) => {
        const s = String(sql);
        if (s.includes("SELECT id,session_id,payload FROM anchor_local_orders")) {
          return {
            rowCount: 1,
            rows: [{
              id: "ord_1",
              session_id: "ts_1",
              payload: {
                items: [{ id: "line_1", itemCode: "FOOD1", itemName: "Paneer Tikka", quantity: 1, unitPrice: 250, routing: "KITCHEN_LINE" }]
              }
            }]
          };
        }
        if (s.includes("SELECT id,status FROM anchor_local_tickets")) {
          return { rowCount: 1, rows: [{ id: "tkt_1", status: "QUEUED" }] };
        }
        if (s.includes("UPDATE anchor_local_orders SET order_status=")) {
          updatedOrderStatus = params[0];
          return { rowCount: 1, rows: [] };
        }
        if (s.includes("UPDATE anchor_local_tickets SET status='CANCELLED'")) {
          cancelledTicket = true;
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    })
  };

  const baseUrl = await startTestServer(t, db);
  const res = await fetch(`${baseUrl}/api/orders/ord_1/cancel-line`, {
    method: "POST",
    headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ lineId: "line_1", reasonCode: "GUEST_CHANGED_MIND" })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(updatedOrderStatus, "CANCELLED");
  assert.equal(cancelledTicket, true);
  assert.equal(body.orderStatus, "CANCELLED");
  assert.equal(body.subtotal, 0);
});

test("Chef role is authorized to create/update recipes, recipe_ingredients, and link kitchen_menu_items", async () => {
  const { canAccessCollection } = await import("../src/security/collectionPermissions.mjs");
  assert.equal(canAccessCollection("role-chef", "recipes", "POST").allowed, true);
  assert.equal(canAccessCollection("role-chef", "recipes", "PATCH").allowed, true);
  assert.equal(canAccessCollection("role-chef", "recipe_ingredients", "POST").allowed, true);
  assert.equal(canAccessCollection("role-chef", "recipe_ingredients", "PATCH").allowed, true);
  assert.equal(canAccessCollection("role-chef", "kitchen_menu_items", "PATCH").allowed, true);
  assert.equal(canAccessCollection("role-chef", "recipes", "DELETE").allowed, false);
});
