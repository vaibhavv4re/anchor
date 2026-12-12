const truthy = new Set(["1", "true", "yes", "on"]);

export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535");
  const host = env.HOST || "127.0.0.1";
  const allowLanBind = truthy.has(String(env.ALLOW_LAN_BIND || "").toLowerCase());
  if (!["127.0.0.1", "::1", "localhost"].includes(host) && !allowLanBind) {
    throw new Error("Non-loopback HOST requires ALLOW_LAN_BIND=true");
  }
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  let parsed;
  try { parsed = new URL(databaseUrl); } catch { throw new Error("DATABASE_URL must be a valid PostgreSQL URL"); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) throw new Error("DATABASE_URL must use the postgres:// or postgresql:// scheme");
  const tlsCertPath = String(env.TLS_CERT_PATH || "").trim() || null;
  const tlsKeyPath = String(env.TLS_KEY_PATH || "").trim() || null;
  if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) {
    throw new Error("Both TLS_CERT_PATH and TLS_KEY_PATH must be set together");
  }
  return Object.freeze({ host, port, databaseUrl, allowLanBind, tlsCertPath, tlsKeyPath });
}
