/**
 * Anchor LAN -> Dedicated Supabase Online Replica (One-Way Sync Worker)
 *
 * Completely decoupled from the LAN API server and browser apps.
 * If internet is down or Supabase returns an error, local dining service is unaffected;
 * failed tables keep their previous cursor and retry automatically on the next cycle.
 *
 * Usage:
 *   node --env-file=server/.env --env-file=server/sync.env server/src/syncWorker.mjs --dry-run
 *   node --env-file=server/.env --env-file=server/sync.env server/src/syncWorker.mjs --once
 *   node --env-file=server/.env --env-file=server/sync.env server/src/syncWorker.mjs --once --full
 *   node --env-file=server/.env --env-file=server/sync.env server/src/syncWorker.mjs
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "./database.mjs";
import { SYNC_TABLES } from "./syncManifest.mjs";

const truthy = new Set(["1", "true", "yes", "on"]);

export function sanitizeRowForReplica(row, omitCols = []) {
  if (!omitCols.length) return row;
  const copy = { ...row };
  for (const col of omitCols) delete copy[col];
  return copy;
}

export function buildSupabaseHeaders(secretKey) {
  const headers = {
    apikey: secretKey,
    "Content-Type": "application/json",
    Prefer: "resolution=merge-duplicates,return=minimal"
  };
  // Legacy service_role JWTs require Authorization Bearer; new sb_secret_ keys authenticate via apikey.
  if (String(secretKey || "").startsWith("eyJ")) {
    headers.Authorization = `Bearer ${secretKey}`;
  }
  return headers;
}

export async function upsertBatch({ fetchImpl = fetch, supabaseUrl, secretKey, table, pk, rows }) {
  if (!rows.length) return { count: 0 };
  const base = supabaseUrl.replace(/\/+$/, "");
  const qs = pk.length ? `?on_conflict=${encodeURIComponent(pk.join(","))}` : "";
  const url = `${base}/rest/v1/${encodeURIComponent(table)}${qs}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: buildSupabaseHeaders(secretKey),
    body: JSON.stringify(rows)
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP_${res.status}: ${body.slice(0, 300)}`);
  }
  return { count: rows.length };
}

export async function runSyncCycle({
  database,
  supabaseUrl,
  secretKey,
  batchSize = 100,
  full = false,
  dryRun = false,
  tables = SYNC_TABLES,
  fetchImpl = fetch,
  log = console.log
}) {
  const summary = { tablesChecked: 0, tablesSynced: 0, rowsSynced: 0, errors: [] };
  const stateRes = await database.query(
    "SELECT table_name, last_synced_at::text AS last_synced_at FROM anchor_local_sync_state"
  );
  const cursors = new Map(stateRes.rows.map((r) => [r.table_name, r.last_synced_at]));

  for (const spec of tables) {
    summary.tablesChecked++;
    const { table, pk, cursorCol, omitCols } = spec;
    const since = (!full && cursorCol) ? (cursors.get(table) || null) : null;
    try {
      const q = since
        ? {
            text: `SELECT * FROM "${table}" WHERE "${cursorCol}" > $1 ORDER BY "${cursorCol}" ASC`,
            values: [since]
          }
        : {
            text: cursorCol ? `SELECT * FROM "${table}" ORDER BY "${cursorCol}" ASC` : `SELECT * FROM "${table}"`,
            values: []
          };
      const rowsRes = await database.query(q.text, q.values);
      const rows = rowsRes.rows.map((r) => sanitizeRowForReplica(r, omitCols));

      if (dryRun) {
        if (rows.length > 0) log(`[sync:dry-run] ${table}: ${rows.length} row(s) pending`);
        summary.rowsSynced += rows.length;
        continue;
      }

      if (!rows.length) continue;

      for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        await upsertBatch({ fetchImpl, supabaseUrl, secretKey, table, pk, rows: chunk });
      }

      let maxCursor = null;
      if (cursorCol) {
        const mcRes = await database.query(`SELECT MAX("${cursorCol}")::text AS max_cursor FROM "${table}"`);
        maxCursor = mcRes.rows[0]?.max_cursor || null;
      }

      await database.query(
        `INSERT INTO anchor_local_sync_state (table_name, last_synced_at, last_row_count, total_synced, last_error, updated_at)
         VALUES ($1, $2::timestamptz, $3::int, $3::bigint, NULL, NOW())
         ON CONFLICT (table_name) DO UPDATE SET
           last_synced_at = COALESCE(EXCLUDED.last_synced_at, anchor_local_sync_state.last_synced_at),
           last_row_count = EXCLUDED.last_row_count,
           total_synced = anchor_local_sync_state.total_synced + EXCLUDED.last_row_count,
           last_error = NULL,
           updated_at = NOW()`,
        [table, maxCursor || new Date().toISOString(), rows.length]
      );

      summary.tablesSynced++;
      summary.rowsSynced += rows.length;
      log(`[sync] ${table}: synced ${rows.length} row(s)`);
    } catch (err) {
      summary.errors.push({ table, error: err.message });
      console.warn(`[sync] ${table} failed (cursor kept): ${err.message}`);
      if (!dryRun) {
        await database.query(
          `INSERT INTO anchor_local_sync_state (table_name, last_error, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (table_name) DO UPDATE SET last_error = EXCLUDED.last_error, updated_at = NOW()`,
          [table, String(err.message).slice(0, 500)]
        ).catch(() => {});
      }
    }
  }

  return summary;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const once = args.has("--once") || dryRun;
  const full = args.has("--full");

  const databaseUrl = process.env.DATABASE_URL;
  const supabaseUrl = String(process.env.SYNC_SUPABASE_URL || "").trim();
  const secretKey = String(process.env.SYNC_SUPABASE_SECRET_KEY || "").trim();
  const enabled = truthy.has(String(process.env.SYNC_ENABLED || "").toLowerCase());
  const intervalSec = Math.max(10, Number(process.env.SYNC_INTERVAL_SECONDS || 30));
  const batchSize = Math.max(10, Math.min(500, Number(process.env.SYNC_BATCH_SIZE || 100)));

  if (!databaseUrl) throw new Error("DATABASE_URL is required (load server/.env)");
  if (!dryRun && (!supabaseUrl || !secretKey)) {
    throw new Error("SYNC_SUPABASE_URL and SYNC_SUPABASE_SECRET_KEY are required in server/sync.env");
  }
  if (!once && !enabled) {
    console.log("[sync] SYNC_ENABLED=false in server/sync.env; exiting cleanly.");
    return;
  }

  const database = createDatabase(databaseUrl);
  await database.migrate();

  const tick = async () => {
    const res = await runSyncCycle({ database, supabaseUrl, secretKey, batchSize, full, dryRun });
    console.log(`[sync] cycle done: tables=${res.tablesSynced}/${res.tablesChecked} rows=${res.rowsSynced} errors=${res.errors.length}`);
  };

  if (once) {
    await tick();
    await database.close();
    return;
  }

  console.log(`[sync] daemon started (interval=${intervalSec}s, batchSize=${batchSize}, target=${supabaseUrl})`);
  let running = false;
  const loop = async () => {
    if (running) return;
    running = true;
    try { await tick(); } catch (e) { console.warn("[sync] loop error:", e.message); }
    finally { running = false; }
  };
  await loop();
  const timer = setInterval(loop, intervalSec * 1000);
  const stop = async () => {
    clearInterval(timer);
    await database.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("[sync] startup failed:", err.message);
    process.exitCode = 1;
  });
}
