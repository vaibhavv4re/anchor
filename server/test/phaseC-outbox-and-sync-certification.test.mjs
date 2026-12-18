import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/database.mjs";
import { runOutboxSyncCycle } from "../src/syncWorker.mjs";

test("Phase C (C1 & C2, PostgreSQL 16 isolated schema): outbox retries, restart recovery, delete+recreate coalescing, and cloud-sync isolation", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const probe = new pg.Pool({ connectionString: dbUrl });
  let pgAvailable = false;
  try {
    await probe.query("SELECT 1");
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  } finally {
    await probe.end().catch(() => {});
  }
  if (!pgAvailable) {
    t.skip("Local PostgreSQL not reachable");
    return;
  }

  const suffix = randomUUID().slice(0, 8);
  const schemaName = `cert_c1c2_${suffix}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl });
  await adminPool.query(`CREATE SCHEMA ${schemaName}`);
  const sep = dbUrl.includes("?") ? "&" : "?";
  const scopedUrl = `${dbUrl}${sep}options=-csearch_path%3D${schemaName}`;

  t.after(async () => {
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
  });

  const db = createDatabase(scopedUrl);
  await db.migrate();
  t.after(() => db.close().catch(() => {}));

  const tenantId = `tenant_pc_${suffix}`;
  const areaId = `area_pc_${suffix}`;
  const tableId = `tbl_pc_${suffix}`;
  const tempTableId = `tbl_tmp_${suffix}`;

  // 1. C2: Local operational writes succeed while Supabase is unreachable (429 / 503 / network error)
  await db.query("INSERT INTO anchor_local_tenants (id, name, legal_name) VALUES ($1, 'Phase C Test', 'Phase C LLP')", [tenantId]);
  await db.query("INSERT INTO anchor_local_dining_areas (id, tenant_id, area_code, area_name, area_type) VALUES ($1, $2, 'MAIN', 'Main', 'DINING')", [areaId, tenantId]);
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-C1', 81)", [tableId, tenantId, areaId]);

  // Delete + recreate same PK in outbox -> must coalesce to UPSERT
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-TMP1', 82)", [tempTableId, tenantId, areaId]);
  await db.query("DELETE FROM anchor_local_tables WHERE id=$1", [tempTableId]);
  await db.query("INSERT INTO anchor_local_tables (id, tenant_id, area_id, table_code, table_number) VALUES ($1, $2, $3, 'T-TMP2', 83)", [tempTableId, tenantId, areaId]);

  const unackedBefore = await db.query(
    "SELECT seq, operation FROM anchor_local_sync_outbox WHERE tenant_id=$1 AND acked_at IS NULL ORDER BY seq ASC",
    [tenantId]
  );
  assert.ok(unackedBefore.rowCount >= 6);

  const testLockKey = 604999;

  // Attempt 1: 429 rate limit
  const r429 = await runOutboxSyncCycle({
    database: db,
    supabaseUrl: "https://example.supabase.co",
    secretKey: "sb_secret_test",
    advisoryLockKey: testLockKey,
    log: () => {},
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => "rate limited" })
  });
  assert.ok(r429.failedSeqs >= 6);

  // Attempt 2: 503 outage -> attempts increments to 2, acked_at still NULL
  const r503 = await runOutboxSyncCycle({
    database: db,
    supabaseUrl: "https://example.supabase.co",
    secretKey: "sb_secret_test",
    advisoryLockKey: testLockKey,
    log: () => {},
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => "unavailable" })
  });
  assert.ok(r503.failedSeqs >= 6);

  const failedRows = await db.query(
    "SELECT attempts, last_error, acked_at FROM anchor_local_sync_outbox WHERE tenant_id=$1",
    [tenantId]
  );
  assert.ok(failedRows.rows.every((r) => r.attempts >= 2 && r.acked_at === null && r.last_error));

  // 2. C1: Restart recovery (fresh Database pool) + outbound-only HTTP method verification
  const dbRestarted = createDatabase(scopedUrl);
  t.after(() => dbRestarted.close().catch(() => {}));

  const httpMethodsSeen = [];
  const recreatedRowsSeen = [];
  const rRecover = await runOutboxSyncCycle({
    database: dbRestarted,
    supabaseUrl: "https://example.supabase.co",
    secretKey: "sb_secret_test",
    batchSize: 500,
    advisoryLockKey: testLockKey,
    log: () => {},
    fetchImpl: async (url, opts = {}) => {
      httpMethodsSeen.push(opts.method);
      if (url.includes("anchor_local_tables") && opts.body) {
        const parsed = JSON.parse(opts.body);
        recreatedRowsSeen.push(...parsed.filter((row) => row.id === tempTableId));
      }
      return { ok: true, status: 201, text: async () => "" };
    }
  });
  assert.equal(rRecover.failedSeqs, 0);
  // Outbound-only: only POST (upsert) or DELETE, never GET
  assert.ok(httpMethodsSeen.every((m) => m === "POST" || m === "DELETE"));
  // Delete+recreate coalesced to latest recreated row
  assert.equal(recreatedRowsSeen.length, 1);
  assert.equal(recreatedRowsSeen[0].table_code, "T-TMP2");

  // All test tenant outbox rows are durably acknowledged
  const unackedAfter = await dbRestarted.query(
    "SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE tenant_id=$1 AND acked_at IS NULL",
    [tenantId]
  );
  assert.equal(unackedAfter.rows[0].cnt, 0);
});
