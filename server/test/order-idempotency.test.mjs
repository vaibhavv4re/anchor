import test from "node:test";
import assert from "node:assert/strict";
import { buildOrderFingerprint } from "../src/localApi.mjs";

test("order fingerprint is stable for an identical retry", () => {
  const lines = [{ itemCode: "FOOD-01", quantity: 2, notes: "no onion" }];
  assert.equal(buildOrderFingerprint("session-1", lines), buildOrderFingerprint("session-1", lines));
});

test("order fingerprint changes when session, quantity, item or notes change", () => {
  const original = [{ itemCode: "FOOD-01", quantity: 2, notes: "no onion" }];
  const fingerprint = buildOrderFingerprint("session-1", original);
  assert.notEqual(fingerprint, buildOrderFingerprint("session-2", original));
  assert.notEqual(fingerprint, buildOrderFingerprint("session-1", [{ ...original[0], quantity: 3 }]));
  assert.notEqual(fingerprint, buildOrderFingerprint("session-1", [{ ...original[0], itemCode: "FOOD-02" }]));
  assert.notEqual(fingerprint, buildOrderFingerprint("session-1", [{ ...original[0], notes: "extra spicy" }]));
});
