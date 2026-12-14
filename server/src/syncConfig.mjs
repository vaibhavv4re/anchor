import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SYNC_ENV_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../sync.env");
const truthy = new Set(["1", "true", "yes", "on"]);

export function readSyncConfig(env = process.env) {
  const fileVars = {};
  if (existsSync(SYNC_ENV_PATH)) {
    const raw = readFileSync(SYNC_ENV_PATH, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      fileVars[key] = val;
    }
  }
  const get = (k) => (env[k] !== undefined && env[k] !== "" ? env[k] : fileVars[k] || "");
  const supabaseUrl = String(get("SYNC_SUPABASE_URL")).trim();
  const secretKey = String(get("SYNC_SUPABASE_SECRET_KEY")).trim();
  const enabled = truthy.has(String(get("SYNC_ENABLED")).toLowerCase());
  const intervalSeconds = Math.max(10, Number(get("SYNC_INTERVAL_SECONDS") || 30));
  const batchSize = Math.max(10, Math.min(500, Number(get("SYNC_BATCH_SIZE") || 100)));
  let targetHost = "";
  try {
    if (supabaseUrl) targetHost = new URL(supabaseUrl).host;
  } catch {
    targetHost = "";
  }
  return {
    enabled,
    configured: Boolean(supabaseUrl && secretKey),
    supabaseUrl,
    secretKey,
    targetHost,
    intervalSeconds,
    batchSize
  };
}
