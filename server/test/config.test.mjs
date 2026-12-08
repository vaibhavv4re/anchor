import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
const valid = { DATABASE_URL: "postgresql://anchor:secret@127.0.0.1:5432/anchor_local" };

test("defaults to loopback and local-only safe binding", () => {
  const config = loadConfig(valid);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8787);
  assert.equal(config.allowLanBind, false);
});
test("rejects LAN binding unless explicitly enabled", () => {
  assert.throws(() => loadConfig({ ...valid, HOST: "0.0.0.0" }), /ALLOW_LAN_BIND/);
  assert.equal(loadConfig({ ...valid, HOST: "0.0.0.0", ALLOW_LAN_BIND: "true" }).host, "0.0.0.0");
});
test("rejects non-PostgreSQL database URLs", () => {
  assert.throws(() => loadConfig({ DATABASE_URL: "https://example.com" }), /PostgreSQL URL/);
});
test("rejects invalid ports", () => {
  assert.throws(() => loadConfig({ ...valid, PORT: "70000" }), /PORT/);
});
