import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runOutboxSyncCycle } from "../../server/src/syncWorker.mjs";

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

export async function runSuite8OfflineSync({ env, seeded }) {
  const { baseUrl, database: db, runId } = env;
  const { staff, tenantId } = seeded;
  const sequence = [];
  const step = (msg) => sequence.push({ step: sequence.length + 1, action: msg, at: new Date().toISOString() });

  const tokManager = await loginApi(baseUrl, staff.manager.pin);

  // 1. Outbox accumulated during local-only restaurant operations (Suites 1-7)
  step("Verify outbox accumulated changes locally and excluded print_agents/device_sessions/pin_hash");
  const statusOffline = await apiReq(baseUrl, "GET", "/api/sync/status", { token: tokManager });
  assert.equal(statusOffline.status, 200);
  assert.ok(statusOffline.data.outboxQueueDepth > 0, "Expected accumulated outbox rows");

  const secretCheck = await db.query(
    `SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox
     WHERE table_name IN ('anchor_local_print_agents', 'anchor_local_device_sessions', 'anchor_local_sessions')
        OR (row_data IS NOT NULL AND row_data ? 'pin_hash')`
  );
  assert.equal(secretCheck.rows[0].cnt, 0, "Excluded table or pin_hash found in sync outbox!");

  // 2. Coalescing + Delete tombstones (INSERT->UPDATE->DELETE and DELETE->INSERT)
  step("Create delete tombstone and delete-then-recreate sequence in local DB");
  const delAreaId = `area_del_${randomUUID().slice(0, 8)}`;
  const recAreaId = `area_rec_${randomUUID().slice(0, 8)}`;
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'DEL', 'Temp Area', 'DINING')", [delAreaId, tenantId]);
  await db.query("UPDATE anchor_local_dining_areas SET area_name = 'Temp Area v2' WHERE id = $1", [delAreaId]);
  await db.query("DELETE FROM anchor_local_dining_areas WHERE id = $1", [delAreaId]);

  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'REC', 'Rec v1', 'DINING')", [recAreaId, tenantId]);
  await db.query("DELETE FROM anchor_local_dining_areas WHERE id = $1", [recAreaId]);
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'REC', 'Rec Final', 'DINING')", [recAreaId, tenantId]);

  // 3. Simulate cloud outage (HTTP 503) -> outbox fails safely without losing or acking rows
  step("Run outbox worker while Supabase returns 503 and verify rows remain unacked with attempts=1");
  const failCycle = await runOutboxSyncCycle({
    database: db,
    supabaseUrl: "https://offline.invalid",
    secretKey: "sb_secret_test",
    batchSize: 100,
    advisoryLockKey: 604155,
    log: () => {},
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => "Cloud unavailable" })
  });
  assert.ok(failCycle.errors.length > 0);
  const stillUnacked = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE acked_at IS NULL")).rows[0].cnt;
  assert.ok(stillUnacked > 0);

  // 4. Restore cloud connectivity -> drain entire outbox and verify tombstones + coalesced upserts
  step("Restore Supabase connectivity, drain entire outbox, and verify tombstone DELETE + 0 remaining");
  const cloudRequests = [];
  let guard = 0;
  let totalAcked = 0;
  while (guard++ < 25) {
    const res = await runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      batchSize: 500,
      advisoryLockKey: 604155,
      log: () => {},
      fetchImpl: async (url, opts) => {
        cloudRequests.push({ method: opts.method, url, body: opts.body ? JSON.parse(opts.body) : null });
        return { ok: true, status: 201, text: async () => "" };
      }
    });
    assert.equal(res.errors.length, 0, `Cloud recovery cycle had errors: ${JSON.stringify(res.errors)}`);
    totalAcked += res.ackedSeqs;
    const rem = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE acked_at IS NULL")).rows[0].cnt;
    if (rem === 0) break;
  }

  const finalUnacked = (await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE acked_at IS NULL")).rows[0].cnt;
  assert.equal(finalUnacked, 0, `Expected 0 unacked outbox rows after recovery, found ${finalUnacked}`);

  assert.ok(
    cloudRequests.some((r) => r.method === "DELETE" && r.url.includes("anchor_local_dining_areas") && r.url.includes(delAreaId)),
    "Expected DELETE tombstone request for deleted dining area"
  );
  assert.ok(
    cloudRequests.some((r) => r.method === "POST" && r.url.includes("anchor_local_dining_areas") && Array.isArray(r.body) && r.body.some((row) => row.id === recAreaId && row.area_name === "Rec Final")),
    "Expected coalesced UPSERT for recreated dining area"
  );

  // 5. Verify /api/sync/status reports 0 queue depth and 0 failed outbox entries
  step("Verify /api/sync/status reports 0 outboxQueueDepth and 0 failedOutboxCount");
  const statusRecovered = await apiReq(baseUrl, "GET", "/api/sync/status", { token: tokManager });
  assert.equal(statusRecovered.status, 200);
  assert.equal(statusRecovered.data.outboxQueueDepth, 0);
  assert.equal(statusRecovered.data.failedOutboxCount, 0);

  return {
    name: "suite8-offline-sync",
    status: "PASSED",
    sequence,
    metrics: {
      initialOfflineDepth: statusOffline.data.outboxQueueDepth,
      totalAckedAfterRecovery: totalAcked,
      remainingUnacked: finalUnacked
    }
  };
}
