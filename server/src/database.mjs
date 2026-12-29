import pg from "pg";
import { readFile } from "node:fs/promises";
import { backfillLegacyStockOperationFingerprints } from "./services/inventoryService.mjs";
const { Pool } = pg;

export const ORDERED_FILE_MIGRATIONS = [
  "002_local_restaurant",
  "003_order_idempotency",
  "004_menu_variants_and_tax",
  "005_billing_and_cashier",
  "006_inventory_recipes_purchasing",
  "007_text_domain_ids",
  "008_printing_and_routing",
  "009_domain_parity_tables",
  "010_sync_state",
  "011_print_agent_devices",
  "012_transaction_integrity",
  "013_settlement_fingerprint",
  "014_settlement_round_off",
  "015_inventory_integrity",
  "016_printing_reliability",
  "017_realtime_and_sync_outbox",
  "018_backfill_legacy_stock_operations",
  "019_create_offers",
  "020_lan_pagination_indexes",
  "021_retail_invoice_bill_class",
  "022_standardize_kingfisher_can_uom"
];

export async function runMigrationsWithClient(client, readSqlFile = (name) => readFile(new URL(`./migrations/${name}.sql`, import.meta.url), "utf8")) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS anchor_schema_migrations (
      version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const core = await client.query("SELECT 1 FROM anchor_schema_migrations WHERE version=$1", ["001_local_platform"]);
  if (!core.rowCount) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS anchor_audit_events (
        id BIGSERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT,
        action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, correlation_id TEXT,
        details JSONB NOT NULL DEFAULT '{}'::jsonb, occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_anchor_audit_tenant_time ON anchor_audit_events (tenant_id, occurred_at DESC);
      CREATE TABLE IF NOT EXISTS anchor_idempotency_keys (
        tenant_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, operation TEXT NOT NULL,
        response_status INTEGER, response_body JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (tenant_id, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS anchor_print_jobs (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
        document_type TEXT NOT NULL CHECK (document_type IN ('KOT','BOT','CUSTOMER_BILL','CASHIER_REPORT')),
        destination TEXT NOT NULL, payload JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','DISPATCHING','SPOOLER_ACCEPTED','FAILED','CANCELLED')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (tenant_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_anchor_print_jobs_queue ON anchor_print_jobs (status, created_at);
    `);
    await client.query("INSERT INTO anchor_schema_migrations (version) VALUES ($1)", ["001_local_platform"]);
  }
  for (const version of ORDERED_FILE_MIGRATIONS) {
    const applied = await client.query("SELECT 1 FROM anchor_schema_migrations WHERE version=$1", [version]);
    if (!applied.rowCount) {
      const sql = await readSqlFile(version);
      await client.query(sql);
      await client.query("INSERT INTO anchor_schema_migrations (version) VALUES ($1)", [version]);
    }
  }
}

export function createDatabase(databaseUrl) {
  const pool = new Pool({
    connectionString: databaseUrl, max: 10, idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000, statement_timeout: 10000,
    application_name: "anchor-lan-server"
  });
  pool.on("error", error => console.error("[anchor-lan] idle PostgreSQL client error:", error.message));
  return {
    query: (sql, values) => pool.query(sql, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
    async withAdvisoryLock(lockKey, work) {
      const client = await pool.connect();
      let acquired = false;
      try {
        const res = await client.query("SELECT pg_try_advisory_lock($1) AS acquired", [lockKey]);
        acquired = Boolean(res.rows[0]?.acquired);
        if (!acquired) return { acquired: false, result: null };
        const result = await work(client);
        return { acquired: true, result };
      } finally {
        if (acquired) {
          await client.query("SELECT pg_advisory_unlock($1)", [lockKey]).catch(() => {});
        }
        client.release();
      }
    },
    async ping() {
      const result = await pool.query("SELECT 1 AS ok");
      return result.rows[0]?.ok === 1;
    },
    async migrate() {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await runMigrationsWithClient(client);
        await backfillLegacyStockOperationFingerprints(client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
    close: () => pool.end()
  };
}
