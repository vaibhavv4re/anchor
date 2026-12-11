import test from "node:test";
import assert from "node:assert/strict";
import { hashPin, verifyPin, issueToken, tokenHash } from "../src/security.mjs";

test("PIN hashes are salted and verify without storing plaintext",async()=>{
  const a=await hashPin("2468");
  const b=await hashPin("2468");
  assert.notEqual(a,b);
  assert.match(a,/^scrypt\$/);
  assert.equal(await verifyPin("2468",a),true);
  assert.equal(await verifyPin("1111",a),false);
});
test("PIN validation rejects weak or malformed values",async()=>{
  await assert.rejects(()=>hashPin("123"));
  await assert.rejects(()=>hashPin("abcdefgh"));
});
test("session bearer token is random and only its digest is persisted",()=>{
  const a=issueToken(),b=issueToken();
  assert.notEqual(a.token,b.token);
  assert.notEqual(a.hash,b.hash);
  assert.equal(tokenHash(a.token),a.hash);
  assert.notEqual(tokenHash(a.token),a.token);
});

test("verifyPin supports sha256$<hex> hashes for imported production identities", async ()=>{
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update("333333").digest("hex");
  const stored = `sha256$${digest}`;
  assert.equal(await verifyPin("333333", stored), true);
  assert.equal(await verifyPin("999999", stored), false);
});
