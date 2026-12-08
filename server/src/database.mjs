import pg from "pg";
import { readFile } from "node:fs/promises";
const { Pool } = pg;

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
        const idempotency = await client.query("SELECT 1 FROM anchor_schema_migrations WHERE version=$1", ["003_order_idempotency"]);
        if (!idempotency.rowCount) {
          const sql = await readFile(new URL("./migrations/003_order_idempotency.sql", import.meta.url), "utf8");
          await client.query(sql);
          await client.query("INSERT INTO anchor_schema_migrations (version) VALUES ($1)", ["003_order_idempotency"]);
        }
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
    async ping() {
      const result = await pool.query("SELECT 1 AS ok");
      return result.rows[0]?.ok === 1;
    },
    async migrate() {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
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
        const restaurant = await client.query("SELECT 1 FROM anchor_schema_migrations WHERE version=$1", ["002_local_restaurant"]);
        if (!restaurant.rowCount) {
          const sql = await readFile(new URL("./migrations/002_local_restaurant.sql", import.meta.url), "utf8");
          await client.query(sql);
          await client.query("INSERT INTO anchor_schema_migrations (version) VALUES ($1)", ["002_local_restaurant"]);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },
    close: () => pool.end()
  };
}
