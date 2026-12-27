import test from "node:test";
import assert from "node:assert/strict";
import { createUuidV4 } from "../captain/uuid.js";

test("uses native randomUUID when the browser provides it", () => {
  const expected = "native-uuid-value";
  const uuid = createUuidV4({
    randomUUID: () => expected,
    getRandomValues() {
      throw new Error("fallback should not be used");
    }
  });
  assert.equal(uuid, expected);
});

test("creates a valid RFC 4122 version 4 UUID using getRandomValues fallback", () => {
  const uuid = createUuidV4({
    getRandomValues(bytes) {
      bytes.fill(0xff);
      return bytes;
    }
  });

  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test("fails closed when secure random generation is unavailable", () => {
  assert.throws(
    () => createUuidV4({}),
    /Secure UUID generation is unavailable/
  );
});
