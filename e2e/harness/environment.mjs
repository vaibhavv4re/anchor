import { randomUUID } from "node:crypto";
import { createDatabase } from "../../server/src/database.mjs";
import { createHttpServer } from "../../server/src/server.mjs";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function redactSecrets(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/pass|pin|secret|token|authorization|cookie|credential/i.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactSecrets(v);
    }
  }
  return out;
}

export function assertTestEnvironmentSafe(rawDatabaseUrl) {
  if (!rawDatabaseUrl) {
    throw new Error("ENV_SAFETY_ABORT: DATABASE_URL is not set.");
  }
  const parsed = new URL(rawDatabaseUrl);
  if (!parsed.protocol.startsWith("postgres")) {
    throw new Error(`ENV_SAFETY_ABORT: Non-PostgreSQL protocol "${parsed.protocol}" rejected.`);
  }
  if (!LOCAL_HOSTS.has(parsed.hostname) && process.env.ANCHOR_E2E_ALLOW_REMOTE !== "true") {
    throw new Error(`ENV_SAFETY_ABORT: Refusing to run E2E against non-local host "${parsed.hostname}".`);
  }
  if (/supabase\.co$/i.test(parsed.hostname)) {
    throw new Error("ENV_SAFETY_ABORT: Refusing to run E2E against Supabase cloud host.");
  }
  return parsed;
}

export async function createIsolatedTestEnvironment({ seed = Date.now() } = {}) {
  const rawUrl = process.env.DATABASE_URL;
  const parsed = assertTestEnvironmentSafe(rawUrl);

  const runId = `${String(seed).replace(/[^a-zA-Z0-9]/g, "")}_${randomUUID().slice(0, 8)}`.toLowerCase();
  const schemaName = `e2e_sim_${runId}`;
  if (schemaName === "public" || !schemaName.startsWith("e2e_sim_")) {
    throw new Error(`ENV_SAFETY_ABORT: Invalid schema name "${schemaName}".`);
  }

  const bootstrapDb = createDatabase(rawUrl);
  try {
    const ok = await bootstrapDb.ping();
    if (!ok) throw new Error("ENV_SAFETY_ABORT: Local PostgreSQL ping failed.");
    await bootstrapDb.query(`CREATE SCHEMA "${schemaName}"`);
  } finally {
    await bootstrapDb.close();
  }

  const isolatedUrl = new URL(parsed.toString());
  isolatedUrl.searchParams.set("options", `-c search_path=${schemaName}`);
  const database = createDatabase(isolatedUrl.toString());
  await database.migrate();

  const migRes = await database.query("SELECT version FROM anchor_schema_migrations ORDER BY version ASC");
  if (migRes.rowCount < 17) {
    throw new Error(`ENV_SAFETY_ABORT: Expected >=17 migrations in ${schemaName}, found ${migRes.rowCount}`);
  }

  const serverLogs = [];
  const origConsoleError = console.error;
  const origConsoleWarn = console.warn;
  console.error = (...args) => {
    serverLogs.push({ level: "ERROR", at: new Date().toISOString(), message: args.map(String).join(" ") });
    origConsoleError(...args);
  };
  console.warn = (...args) => {
    serverLogs.push({ level: "WARN", at: new Date().toISOString(), message: args.map(String).join(" ") });
    origConsoleWarn(...args);
  };

  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    runId,
    seed,
    schemaName,
    rawDatabaseUrl: rawUrl,
    database,
    server,
    baseUrl,
    serverLogs,
    restoreConsole() {
      console.error = origConsoleError;
      console.warn = origConsoleWarn;
    }
  };
}
