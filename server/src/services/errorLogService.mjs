import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const MAX_RING = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per daily file
const MAX_AGE_DAYS = 14;
const SENSITIVE_KEYS = /pin|password|secret|token|authorization|cookie|hash/i;

function sanitize(value, depth = 0) {
  if (value == null || depth > 4) return value;
  if (typeof value === "string") return value.length > 2000 ? value.slice(0, 2000) + "…[truncated]" : value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 25).map(v => sanitize(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEYS.test(k) ? "[REDACTED]" : sanitize(v, depth + 1);
  }
  return out;
}

function resolveDefaultLogDir() {
  if (process.env.ANCHOR_LOG_DIR) return path.resolve(process.env.ANCHOR_LOG_DIR);
  if (process.platform === "win32") {
    return "C:\\ProgramData\\AnchorLAN\\logs";
  }
  return path.resolve(process.cwd(), "logs");
}

export function createErrorLogService({ logDir = resolveDefaultLogDir(), maxRing = MAX_RING } = {}) {
  const ring = [];
  let activeDir = logDir;
  let diskEnabled = true;

  function ensureDir() {
    if (!diskEnabled) return false;
    try {
      if (!existsSync(activeDir)) mkdirSync(activeDir, { recursive: true });
      return true;
    } catch {
      try {
        activeDir = path.resolve(process.cwd(), "logs");
        if (!existsSync(activeDir)) mkdirSync(activeDir, { recursive: true });
        return true;
      } catch {
        diskEnabled = false;
        return false;
      }
    }
  }

  function filePathForDate(iso) {
    const day = String(iso || new Date().toISOString()).slice(0, 10);
    return path.join(activeDir, `errors-${day}.jsonl`);
  }

  function pruneOldFiles() {
    if (!ensureDir()) return;
    try {
      const cutoff = Date.now() - MAX_AGE_DAYS * 86400 * 1000;
      for (const name of readdirSync(activeDir)) {
        if (!name.startsWith("errors-") || !name.endsWith(".jsonl")) continue;
        const fp = path.join(activeDir, name);
        try {
          const st = statSync(fp);
          if (st.mtimeMs < cutoff) unlinkSync(fp);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function hydrate() {
    if (!ensureDir()) return;
    try {
      const files = readdirSync(activeDir)
        .filter(n => n.startsWith("errors-") && n.endsWith(".jsonl"))
        .sort()
        .slice(-2);
      const loaded = [];
      for (const f of files) {
        const raw = readFileSync(path.join(activeDir, f), "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try { loaded.push(JSON.parse(line)); } catch { /* skip malformed line */ }
        }
      }
      ring.length = 0;
      for (const item of loaded.slice(-maxRing).reverse()) {
        ring.push(item);
      }
    } catch { /* ignore */ }
  }

  function record(entry = {}) {
    const now = entry.timestamp || new Date().toISOString();
    const err = entry.error;
    const normalized = {
      id: entry.id || `log-${randomUUID().slice(0, 8)}`,
      timestamp: now,
      level: String(entry.level || "ERROR").toUpperCase() === "WARN" ? "WARN" : "ERROR",
      source: String(entry.source || "SERVER").toUpperCase(),
      code: String(entry.code || err?.code || "ERROR"),
      message: String(entry.message || err?.message || "Unknown error").slice(0, 1500),
      method: entry.method || null,
      path: entry.path || null,
      status: entry.status ?? null,
      actorId: entry.actorId || null,
      tenantId: entry.tenantId || null,
      pg: (err && (err.code || err.constraint || err.detail || err.table)) ? sanitize({
        code: err.code || null,
        constraint: err.constraint || null,
        table: err.table || null,
        column: err.column || null,
        detail: err.detail || null,
        hint: err.hint || null,
        routine: err.routine || null
      }) : (entry.pg ? sanitize(entry.pg) : null),
      stack: sanitize(entry.stack || err?.stack || null),
      context: entry.context ? sanitize(entry.context) : null
    };

    ring.unshift(normalized);
    if (ring.length > maxRing) ring.length = maxRing;

    if (ensureDir()) {
      try {
        const fp = filePathForDate(now);
        if (existsSync(fp) && statSync(fp).size > MAX_FILE_BYTES) {
          // Rotate oversized same-day file by renaming with timestamp suffix
          // (best-effort; keep appending to a new chunk if needed)
          const rotated = fp.replace(/\.jsonl$/, `-${Date.now()}.jsonl`);
          appendFileSync(rotated, JSON.stringify(normalized) + "\n", "utf8");
        } else {
          appendFileSync(fp, JSON.stringify(normalized) + "\n", "utf8");
        }
      } catch { /* disk write must never crash request handling */ }
    }
    return normalized;
  }

  function query({ level = "ALL", source = "ALL", q = "", limit = 200 } = {}) {
    const lvl = String(level || "ALL").toUpperCase();
    const src = String(source || "ALL").toUpperCase();
    const needle = String(q || "").trim().toLowerCase();
    const max = Math.min(Math.max(Number(limit) || 200, 1), maxRing);

    const filtered = ring.filter(item => {
      if (lvl !== "ALL" && item.level !== lvl) return false;
      if (src !== "ALL" && item.source !== src) return false;
      if (needle) {
        const hay = `${item.code} ${item.message} ${item.path || ""} ${item.pg?.constraint || ""} ${item.pg?.table || ""} ${item.pg?.detail || ""} ${item.stack || ""}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    let errors = 0;
    let warns = 0;
    for (const item of ring) {
      if (item.level === "ERROR") errors++;
      else if (item.level === "WARN") warns++;
    }

    return {
      entries: filtered.slice(0, max),
      stats: {
        total: ring.length,
        errors,
        warns,
        ringMax: maxRing,
        diskEnabled,
        logDir: activeDir
      }
    };
  }

  function clear() {
    ring.length = 0;
    return { cleared: true };
  }

  pruneOldFiles();
  hydrate();

  return { record, query, clear, getLogDir: () => activeDir };
}

export const errorLogService = createErrorLogService();
