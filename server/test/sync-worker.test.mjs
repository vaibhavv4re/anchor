import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeRowForReplica, buildSupabaseHeaders, runSyncCycle } from "../src/syncWorker.mjs";

test("sanitizeRowForReplica strips sensitive columns without mutating source", () => {
  const row = { id: "emp-1", name: "Captain 1", pin_hash: "scrypt$secret" };
  const clean = sanitizeRowForReplica(row, ["pin_hash"]);
  assert.equal("pin_hash" in clean, false);
  assert.equal(clean.name, "Captain 1");
  assert.equal(row.pin_hash, "scrypt$secret");
});

test("buildSupabaseHeaders handles sb_secret and legacy JWT service_role keys", () => {
  const h1 = buildSupabaseHeaders("sb_secret_abc123");
  assert.equal(h1.apikey, "sb_secret_abc123");
  assert.equal(h1.Authorization, undefined);

  const h2 = buildSupabaseHeaders("eyJhbGciOiJIUzI1NiJ9.payload.sig");
  assert.equal(h2.apikey, "eyJhbGciOiJIUzI1NiJ9.payload.sig");
  assert.equal(h2.Authorization, "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig");
});

test("runSyncCycle upserts rows, strips pin_hash, and preserves cursor on HTTP failure", async () => {
  const posted = [];
  const stateUpdates = [];
  const mockDb = {
    async query(sql, params) {
      if (sql.includes("FROM anchor_local_sync_state")) return { rows: [] };
      if (sql.includes('FROM "anchor_local_staff"')) {
        return { rows: [{ id: "emp-1", name: "Captain 1", pin_hash: "secret", created_at: "2026-12-01T00:00:00Z" }] };
      }
      if (sql.includes('FROM "anchor_local_orders"')) {
        return { rows: [{ id: "ord-1", subtotal: 100, updated_at: "2026-12-01T00:00:00Z" }] };
      }
      if (sql.includes("INSERT INTO anchor_local_sync_state")) {
        stateUpdates.push({ sql, params });
        return { rowCount: 1 };
      }
      return { rows: [] };
    }
  };

  const mockFetch = async (url, opts) => {
    posted.push({ url, body: JSON.parse(opts.body) });
    if (url.includes("anchor_local_orders")) {
      return { ok: false, status: 503, text: async () => "temporarily unavailable" };
    }
    return { ok: true, status: 201, text: async () => "" };
  };

  const summary = await runSyncCycle({
    database: mockDb,
    supabaseUrl: "https://example.supabase.co",
    secretKey: "sb_secret_test",
    batchSize: 10,
    tables: [
      { table: "anchor_local_staff", pk: ["id"], cursorCol: "created_at", omitCols: ["pin_hash"] },
      { table: "anchor_local_orders", pk: ["id"], cursorCol: "updated_at", omitCols: [] }
    ],
    fetchImpl: mockFetch,
    log: () => {}
  });

  assert.equal(summary.tablesSynced, 1);
  assert.equal(summary.rowsSynced, 1);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].table, "anchor_local_orders");
  assert.equal("pin_hash" in posted[0].body[0], false);
  assert.match(posted[0].url, /on_conflict=id$/);
  assert.ok(stateUpdates.some((u) => u.params[0] === "anchor_local_orders" && u.sql.includes("last_error")));
});
