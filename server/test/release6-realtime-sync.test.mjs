import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { createRealtimeHub } from "../src/realtime.mjs";
import { SYNC_TABLES, SYNC_TABLE_MAP, EXCLUDED_FROM_REPLICATION } from "../src/syncManifest.mjs";
import { runOutboxSyncCycle, runSyncCycle } from "../src/syncWorker.mjs";
import { hashPin, issueToken, tokenHash } from "../src/security.mjs";

const DB_URL = process.env.DATABASE_URL;

function mkSseRes() {
  const res = new EventEmitter();
  res.writableEnded = false;
  res.chunks = [];
  res.writeHead = (status, headers) => {
    res.status = status;
    res.headers = headers;
  };
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
  };
  return res;
}

test("Release 6: manifest contract excludes secrets/device auth and includes settlement & allocation tables", async () => {
  assert.ok(SYNC_TABLE_MAP.has("anchor_local_settlements"));
  assert.ok(SYNC_TABLE_MAP.has("anchor_local_payment_allocations"));
  assert.equal(SYNC_TABLE_MAP.has("anchor_local_print_agents"), false);
  assert.equal(SYNC_TABLE_MAP.has("anchor_local_device_sessions"), false);
  assert.ok(EXCLUDED_FROM_REPLICATION.includes("anchor_local_print_agents"));
  assert.ok(EXCLUDED_FROM_REPLICATION.includes("anchor_local_device_sessions"));
  assert.deepEqual(SYNC_TABLE_MAP.get("anchor_local_staff")?.omitCols, ["pin_hash"]);

  if (!DB_URL) return;
  const db = createDatabase(DB_URL);
  try {
    const res = await db.query(
      `SELECT DISTINCT event_object_table
       FROM information_schema.triggers
       WHERE trigger_name = 'trg_anchor_sync_outbox'`
    );
    const triggeredTables = new Set(res.rows.map((r) => r.event_object_table));
    assert.equal(triggeredTables.has("anchor_local_print_agents"), false);
    assert.equal(triggeredTables.has("anchor_local_device_sessions"), false);
    assert.equal(triggeredTables.has("anchor_local_settlements"), true);
    assert.equal(triggeredTables.has("anchor_local_payment_allocations"), true);
    assert.equal(triggeredTables.size, SYNC_TABLES.length);
  } finally {
    await db.close();
  }
});

test("Release 6: durable SSE replay is tenant-isolated and emits RESYNC_REQUIRED when retention/limit exceeded", async (t) => {
  if (!DB_URL) return t.skip("DATABASE_URL not set");
  const db = createDatabase(DB_URL);
  await db.migrate();
  const tenantA = `tenant_r6_a_${randomUUID().slice(0, 8)}`;
  const tenantB = `tenant_r6_b_${randomUUID().slice(0, 8)}`;

  try {
    const hub = createRealtimeHub({ database: db, heartbeatMs: 60000, maxReplayEvents: 3 });
    const e1 = await hub.publishAsync(tenantA, "ORDER_CONFIRMED", { orderId: "a-1" });
    await hub.publishAsync(tenantB, "ORDER_CONFIRMED", { orderId: "b-1" });
    const e2 = await hub.publishAsync(tenantA, "TICKET_READY", { ticketId: "t-2" });
    const e3 = await hub.publishAsync(tenantA, "SESSION_SETTLED", { sessionId: "s-3" });

    const r1 = mkSseRes();
    await hub.subscribe(tenantA, "staff-1", r1, { lastEventId: e1.seq });
    const text1 = r1.chunks.join("");
    assert.ok(text1.includes(`id: ${e2.seq}`));
    assert.ok(text1.includes(`id: ${e3.seq}`));
    assert.equal(text1.includes("a-1"), false);
    assert.equal(text1.includes("b-1"), false);
    r1.emit("close");

    // Exceed maxReplayEvents (4 missed events > maxReplayEvents=3)
    await hub.publishAsync(tenantA, "EXTRA_1", { n: 1 });
    await hub.publishAsync(tenantA, "EXTRA_2", { n: 2 });
    const r2 = mkSseRes();
    await hub.subscribe(tenantA, "staff-1", r2, { lastEventId: e1.seq });
    const text2 = r2.chunks.join("");
    assert.ok(text2.includes("event: RESYNC_REQUIRED"));
    assert.ok(text2.includes("MAX_REPLAY_EXCEEDED"));
    r2.emit("close");
  } finally {
    await db.query("DELETE FROM anchor_local_realtime_events WHERE tenant_id = ANY($1)", [[tenantA, tenantB]]);
    await db.close();
  }
});

test("Release 6: POST /api/events/ticket issues single-use stream tickets and rejects reuse", async (t) => {
  if (!DB_URL) return t.skip("DATABASE_URL not set");
  const db = createDatabase(DB_URL);
  await db.migrate();

  const tenantId = `tenant_r6_tkt_${randomUUID().slice(0, 8)}`;
  const staffId = `staff_r6_${randomUUID().slice(0, 8)}`;
  const sessionId = randomUUID();
  const rawToken = issueToken();
  const server = createHttpServer({ database: db });

  try {
    await db.query(
      `INSERT INTO anchor_local_tenants (id, name) VALUES ($1, 'R6 Test')`,
      [tenantId]
    );
    await db.query(
      `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status)
       VALUES ($1, $2, 'Manager R6', 'role-manager', 'manager', $3, 'ACTIVE')`,
      [staffId, tenantId, hashPin("1234")]
    );
    await db.query(
      `INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours')`,
      [sessionId, tenantId, staffId, tokenHash(rawToken)]
    );

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const tktRes = await fetch(`${baseUrl}/api/events/ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rawToken}` }
    });
    assert.equal(tktRes.status, 201);
    const tktBody = await tktRes.json();
    assert.ok(tktBody.ticket);
    assert.ok(tktBody.ttlSeconds > 0);

    // First use succeeds and connects SSE stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events/stream?ticket=${encodeURIComponent(tktBody.ticket)}`, {
      signal: ac.signal
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    assert.ok(text.includes("event: connected"));
    ac.abort();

    // Second use of same ticket fails with 401
    const reuseRes = await fetch(`${baseUrl}/api/events/stream?ticket=${encodeURIComponent(tktBody.ticket)}`);
    assert.equal(reuseRes.status, 401);
  } finally {
    server.close();
    await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_staff WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_tenants WHERE id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_sync_outbox WHERE tenant_id = $1", [tenantId]);
    await db.close();
  }
});

test("Release 6: outbox triggers capture INSERT/UPDATE/DELETE, omit pin_hash, ignore rollbacks, coalesce, handle partial failures & advisory locks", async (t) => {
  if (!DB_URL) return t.skip("DATABASE_URL not set");
  const db = createDatabase(DB_URL);
  await db.migrate();

  const tenantId = `tenant_r6_ob_${randomUUID().slice(0, 8)}`;
  const staffId = `staff_r6_${randomUUID().slice(0, 8)}`;
  const areaId = `area_r6_${randomUUID().slice(0, 8)}`;
  const areaRollbackId = `area_rb_${randomUUID().slice(0, 8)}`;

  try {
    // Ack any pre-existing unrelated outbox rows in local dev DB? No! Leave them untouched and filter or clear only our test tenant after;
    // Wait: runOutboxSyncCycle reads WHERE acked_at IS NULL ORDER BY seq ASC LIMIT 100.
    // Let's temporarily snapshot & ack or ensure our test runs cleanly with a large batchSize or isolated check!
    // Even better: ack pre-existing dev noise? No, never mutate unrelated user data; instead check existing unacked count first.
    const existingRes = await db.query("SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE acked_at IS NULL");
    const preExistingUnacked = existingRes.rows[0].cnt;

    await db.query(`INSERT INTO anchor_local_tenants (id, name) VALUES ($1, 'Outbox Test')`, [tenantId]);
    await db.query(
      `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status)
       VALUES ($1, $2, 'Chef R6', 'role-chef', 'kds', $3, 'ACTIVE')`,
      [staffId, tenantId, hashPin("9999")]
    );

    // Rollback must NOT enqueue outbox rows
    await assert.rejects(
      db.transaction(async (client) => {
        await client.query(
          `INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name) VALUES ($1, $2, 'RB', 'Rollback Area')`,
          [areaRollbackId, tenantId]
        );
        throw new Error("FORCE_ROLLBACK");
      }),
      /FORCE_ROLLBACK/
    );

    // Insert -> Update -> Delete -> Insert for delete-then-recreate coalescing
    await db.query(`INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name) VALUES ($1, $2, 'PATIO', 'Patio v1')`, [areaId, tenantId]);
    await db.query(`UPDATE anchor_local_dining_areas SET area_name = 'Patio v2' WHERE id = $1`, [areaId]);
    await db.query(`DELETE FROM anchor_local_dining_areas WHERE id = $1`, [areaId]);
    await db.query(`INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name) VALUES ($1, $2, 'PATIO', 'Patio Recreated')`, [areaId, tenantId]);

    const obRes = await db.query(
      `SELECT seq, table_name, operation, pk_values, row_data
       FROM anchor_local_sync_outbox
       WHERE tenant_id = $1 AND acked_at IS NULL
       ORDER BY seq ASC`,
      [tenantId]
    );
    const staffEntry = obRes.rows.find((r) => r.table_name === "anchor_local_staff");
    assert.ok(staffEntry);
    assert.equal("pin_hash" in staffEntry.row_data, false);
    assert.equal(obRes.rows.some((r) => r.pk_values?.id === areaRollbackId), false);
    const areaOps = obRes.rows.filter((r) => r.table_name === "anchor_local_dining_areas").map((r) => r.operation);
    assert.deepEqual(areaOps, ["UPSERT", "UPSERT", "DELETE", "UPSERT"]);

    // Partial failure test: fail anchor_local_dining_areas first, succeed others
    const requests = [];
    let failDiningAreas = true;
    const mockFetch = async (url, opts) => {
      requests.push({ method: opts.method, url, body: opts.body ? JSON.parse(opts.body) : null });
      if (failDiningAreas && url.includes("anchor_local_dining_areas")) {
        return { ok: false, status: 503, text: async () => "Supabase maintenance" };
      }
      return { ok: true, status: 201, text: async () => "" };
    };

    const cycle1 = await runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      batchSize: preExistingUnacked + 50,
      fetchImpl: mockFetch,
      log: () => {},
      advisoryLockKey: 604199
    });
    assert.equal(cycle1.skipped, false);
    assert.ok(cycle1.errors.some((e) => e.table === "anchor_local_dining_areas"));

    // Verify staff was acked, dining_areas remained unacked with attempts=1
    const afterFail = await db.query(
      `SELECT table_name, acked_at, attempts, last_error
       FROM anchor_local_sync_outbox WHERE tenant_id = $1`,
      [tenantId]
    );
    assert.ok(afterFail.rows.filter((r) => r.table_name === "anchor_local_staff").every((r) => r.acked_at !== null));
    const failedAreaRows = afterFail.rows.filter((r) => r.table_name === "anchor_local_dining_areas");
    assert.equal(failedAreaRows.length, 4);
    assert.ok(failedAreaRows.every((r) => r.acked_at === null && r.attempts === 1 && r.last_error.includes("503")));

    // Check coalesced UPSERT sent 'Patio Recreated' (single row, not 3)
    const diningPosts = requests.filter((r) => r.method === "POST" && r.url.includes("anchor_local_dining_areas"));
    assert.equal(diningPosts.length, 1);
    assert.equal(diningPosts[0].body.length, 1);
    assert.equal(diningPosts[0].body[0].area_name, "Patio Recreated");

    // Retry with Supabase healthy -> acks all 4 coalesced rows!
    failDiningAreas = false;
    const cycle2 = await runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      batchSize: 50,
      fetchImpl: mockFetch,
      log: () => {},
      advisoryLockKey: 604199
    });
    assert.deepEqual(cycle2.errors, []);
    assert.ok(cycle2.ackedSeqs >= 4);
    const afterRetry = await db.query(
      `SELECT COUNT(*)::int AS unacked FROM anchor_local_sync_outbox WHERE tenant_id = $1 AND acked_at IS NULL`,
      [tenantId]
    );
    assert.equal(afterRetry.rows[0].unacked, 0);

    // Delete tombstone -> issues DELETE HTTP request
    await db.query(`DELETE FROM anchor_local_dining_areas WHERE id = $1`, [areaId]);
    const cycle3 = await runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      batchSize: 50,
      fetchImpl: mockFetch,
      log: () => {},
      advisoryLockKey: 604199
    });
    assert.ok(cycle3.deletedRows >= 1);
    assert.ok(requests.some((r) => r.method === "DELETE" && r.url.includes("anchor_local_dining_areas") && r.url.includes(areaId)));

    // Advisory lock contention test: hold lock on one connection, second worker skips cleanly
    await db.withAdvisoryLock(604199, async () => {
      const contended = await runOutboxSyncCycle({
        database: db,
        supabaseUrl: "https://example.supabase.co",
        secretKey: "sb_secret_test",
        fetchImpl: mockFetch,
        log: () => {},
        advisoryLockKey: 604199
      });
      assert.equal(contended.skipped, true);
      assert.equal(contended.reason, "ADVISORY_LOCK_HELD");
    });
  } finally {
    await db.query("DELETE FROM anchor_local_dining_areas WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_staff WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_tenants WHERE id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_sync_outbox WHERE tenant_id = $1", [tenantId]);
    await db.close();
  }
});

test("Release 6: /api/sync/status reports live outbox queue depth, oldest unacked age, and errors", async (t) => {
  if (!DB_URL) return t.skip("DATABASE_URL not set");
  const db = createDatabase(DB_URL);
  await db.migrate();

  const tenantId = `tenant_r6_st_${randomUUID().slice(0, 8)}`;
  const staffId = `staff_r6_${randomUUID().slice(0, 8)}`;
  const sessionId = randomUUID();
  const rawToken = issueToken();
  const server = createHttpServer({ database: db });

  try {
    await db.query(`INSERT INTO anchor_local_tenants (id, name) VALUES ($1, 'Status Test')`, [tenantId]);
    await db.query(
      `INSERT INTO anchor_local_staff (id, tenant_id, name, role_id, workspace, pin_hash, status)
       VALUES ($1, $2, 'Manager R6', 'role-manager', 'manager', $3, 'ACTIVE')`,
      [staffId, tenantId, hashPin("1234")]
    );
    await db.query(
      `INSERT INTO anchor_local_sessions (id, tenant_id, staff_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '2 hours')`,
      [sessionId, tenantId, staffId, tokenHash(rawToken)]
    );

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/sync/status`, {
      headers: { Authorization: `Bearer ${rawToken}` }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(typeof body.outboxQueueDepth, "number");
    assert.ok(body.outboxQueueDepth >= 2);
    assert.ok(body.oldestUnackedAt !== null);
    assert.equal(typeof body.oldestUnackedAgeSeconds, "number");
    assert.equal(typeof body.failedOutboxCount, "number");
  } finally {
    server.close();
    await db.query("DELETE FROM anchor_local_sessions WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_staff WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_tenants WHERE id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_sync_outbox WHERE tenant_id = $1", [tenantId]);
    await db.close();
  }
});

test("Release 6: full resync and outbox worker serialize on advisory lock and recover after failure", async (t) => {
  if (!DB_URL) return t.skip("DATABASE_URL not set");
  const db = createDatabase(DB_URL);
  await db.migrate();
  const tenantId = `tenant_r6_lock_${randomUUID().slice(0, 8)}`;
  const lockKey = 604177;

  try {
    await db.query(`INSERT INTO anchor_local_tenants (id, name) VALUES ($1, 'Lock Test')`, [tenantId]);

    // 1. Full resync holds lock -> incremental outbox worker cannot acquire it
    let releaseFullFetch;
    const fullBlocked = new Promise((r) => { releaseFullFetch = r; });
    let fullStartedResolve;
    const fullStarted = new Promise((r) => { fullStartedResolve = r; });

    const fullPromise = runSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      full: true,
      tables: [{ table: "anchor_local_tenants", pk: ["id"], cursorCol: "updated_at", omitCols: [] }],
      advisoryLockKey: lockKey,
      log: () => {},
      fetchImpl: async () => {
        fullStartedResolve();
        await fullBlocked;
        return { ok: true, status: 201, text: async () => "" };
      }
    });

    await fullStarted;
    const contestedInc = await runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      advisoryLockKey: lockKey,
      log: () => {},
      fetchImpl: async () => ({ ok: true, status: 201, text: async () => "" })
    });
    assert.equal(contestedInc.skipped, true);
    assert.equal(contestedInc.reason, "ADVISORY_LOCK_HELD");
    releaseFullFetch();
    const fullDone = await fullPromise;
    assert.equal(fullDone.skipped, false);

    // 2. Incremental sync holds lock -> full resync cannot acquire it
    let releaseIncFetch;
    const incBlocked = new Promise((r) => { releaseIncFetch = r; });
    let incStartedResolve;
    const incStarted = new Promise((r) => { incStartedResolve = r; });

    const areaId = `area_lk_${randomUUID().slice(0, 6)}`;
    await db.query(`INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name) VALUES ($1, $2, 'LK', 'Lock Area')`, [areaId, tenantId]);

    const incPromise = runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      batchSize: 200,
      advisoryLockKey: lockKey,
      log: () => {},
      fetchImpl: async () => {
        incStartedResolve();
        await incBlocked;
        return { ok: true, status: 201, text: async () => "" };
      }
    });

    await incStarted;
    const contestedFull = await runSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      full: true,
      tables: [{ table: "anchor_local_tenants", pk: ["id"], cursorCol: "updated_at", omitCols: [] }],
      advisoryLockKey: lockKey,
      log: () => {},
      fetchImpl: async () => ({ ok: true, status: 201, text: async () => "" })
    });
    assert.equal(contestedFull.skipped, true);
    assert.equal(contestedFull.reason, "ADVISORY_LOCK_HELD");
    releaseIncFetch();
    await incPromise;

    // 3. Full resync fails -> lock is released cleanly and outbox remains recoverable
    const areaId2 = `area_lk2_${randomUUID().slice(0, 6)}`;
    await db.query(`INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name) VALUES ($1, $2, 'LK2', 'Lock Area 2')`, [areaId2, tenantId]);

    const failedFull = await runSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      full: true,
      tables: [{ table: "anchor_local_tenants", pk: ["id"], cursorCol: "updated_at", omitCols: [] }],
      advisoryLockKey: lockKey,
      log: () => {},
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => "Cloud error" })
    });
    assert.equal(failedFull.errors.length, 1);

    const recoverOutbox = await runOutboxSyncCycle({
      database: db,
      supabaseUrl: "https://example.supabase.co",
      secretKey: "sb_secret_test",
      batchSize: 200,
      advisoryLockKey: lockKey,
      log: () => {},
      fetchImpl: async () => ({ ok: true, status: 201, text: async () => "" })
    });
    assert.equal(recoverOutbox.skipped, false);
    const unackedAfter = await db.query(
      `SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE tenant_id = $1 AND acked_at IS NULL`,
      [tenantId]
    );
    assert.equal(unackedAfter.rows[0].cnt, 0);
  } finally {
    await db.query("DELETE FROM anchor_local_dining_areas WHERE tenant_id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_tenants WHERE id = $1", [tenantId]);
    await db.query("DELETE FROM anchor_local_sync_outbox WHERE tenant_id = $1", [tenantId]);
    await db.close();
  }
});

test("Release 6: tenant-specific SSE retention gap emits RESYNC_REQUIRED for pruned tenant while intact tenant and server restart replay cleanly", async (t) => {
  if (!DB_URL) return t.skip("DATABASE_URL not set");
  const db = createDatabase(DB_URL);
  await db.migrate();

  const tenantA = `tenant_r6_retA_${randomUUID().slice(0, 8)}`;
  const tenantB = `tenant_r6_retB_${randomUUID().slice(0, 8)}`;

  try {
    const hubBeforeRestart = createRealtimeHub({ database: db, heartbeatMs: 60000 });
    // Interleaved events across Tenant A and Tenant B
    const b1 = await hubBeforeRestart.publishAsync(tenantB, "B_EVENT_1", { n: 1 });
    const a1 = await hubBeforeRestart.publishAsync(tenantA, "A_EVENT_1", { n: 1 });
    const a2 = await hubBeforeRestart.publishAsync(tenantA, "A_EVENT_2", { n: 2 });
    const b2 = await hubBeforeRestart.publishAsync(tenantB, "B_EVENT_2", { n: 2 });
    const a3 = await hubBeforeRestart.publishAsync(tenantA, "A_EVENT_3", { n: 3 });

    // Prune Tenant A's older events (a1, a2) while Tenant B's older b1 remains intact
    await db.query("DELETE FROM anchor_local_realtime_events WHERE tenant_id = $1 AND seq <= $2", [tenantA, a2.seq]);

    // Simulate server restart with a brand new realtime hub instance
    const hubAfterRestart = createRealtimeHub({ database: db, heartbeatMs: 60000 });

    // Tenant A reconnects at a1.seq (pruned) -> must receive RESYNC_REQUIRED even though Tenant B has b1.seq < a1.seq
    const resA = mkSseRes();
    await hubAfterRestart.subscribe(tenantA, "staff-a", resA, { lastEventId: a1.seq });
    const textA = resA.chunks.join("");
    assert.ok(textA.includes("event: RESYNC_REQUIRED"), `Expected RESYNC_REQUIRED for Tenant A, got: ${textA}`);
    assert.ok(textA.includes("EVENT_RETENTION_EXCEEDED"));
    resA.emit("close");

    // Tenant B reconnects at b1.seq (retained) -> must receive normal replay of B_EVENT_2 across restart
    const resB = mkSseRes();
    await hubAfterRestart.subscribe(tenantB, "staff-b", resB, { lastEventId: b1.seq });
    const textB = resB.chunks.join("");
    assert.equal(textB.includes("RESYNC_REQUIRED"), false);
    assert.ok(textB.includes(`id: ${b2.seq}`) && textB.includes("B_EVENT_2"));
    assert.equal(textB.includes("A_EVENT_3"), false);
    resB.emit("close");
  } finally {
    await db.query("DELETE FROM anchor_local_realtime_events WHERE tenant_id = ANY($1)", [[tenantA, tenantB]]);
    await db.close();
  }
});
