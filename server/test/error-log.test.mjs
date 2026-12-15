import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createErrorLogService } from "../src/services/errorLogService.mjs";

test("createErrorLogService buffers entries, sanitizes secrets, writes JSONL, and hydrates on restart", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "anchor-logs-"));
  try {
    const svc = createErrorLogService({ logDir: dir, maxRing: 3 });
    svc.record({
      level: "ERROR",
      source: "SERVER",
      code: "23505",
      message: "duplicate key value",
      method: "POST",
      path: "/api/collections/stock_transactions",
      status: 500,
      error: { code: "23505", constraint: "uq_test", detail: "already exists" },
      context: { pin: "212121", token: "secret-abc", itemCode: "BAR0129" }
    });
    svc.record({ level: "WARN", source: "CLIENT", code: "HTTP_404", message: "Not found" });
    svc.record({ level: "ERROR", source: "SYNC", code: "SYNC_FAILED", message: "Timeout" });
    svc.record({ level: "WARN", source: "SERVER", code: "HTTP_409", message: "Conflict" });

    // Ring buffer capped at 3 (newest first)
    const all = svc.query({});
    assert.equal(all.stats.total, 3);
    assert.equal(all.entries[0].code, "HTTP_409");

    const syncOnly = svc.query({ source: "SYNC" });
    assert.equal(syncOnly.entries.length, 1);
    assert.equal(syncOnly.entries[0].message, "Timeout");

    // Re-hydrate from disk JSONL
    const svc2 = createErrorLogService({ logDir: dir, maxRing: 10 });
    const rehydrated = svc2.query({ q: "23505" });
    assert.equal(rehydrated.entries.length, 1);
    assert.equal(rehydrated.entries[0].pg.constraint, "uq_test");
    assert.equal(rehydrated.entries[0].context.pin, "[REDACTED]");
    assert.equal(rehydrated.entries[0].context.token, "[REDACTED]");
    assert.equal(rehydrated.entries[0].context.itemCode, "BAR0129");

    svc2.clear();
    assert.equal(svc2.query({}).stats.total, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
