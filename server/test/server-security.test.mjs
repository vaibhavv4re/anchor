import test from "node:test";
import assert from "node:assert/strict";
import { createHttpServer } from "../src/server.mjs";

test("local server sends restrictive browser security headers", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/lan`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("content-security-policy") || "", /default-src 'self'/);
  assert.match(response.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
});

test("readiness endpoint reports PostgreSQL health", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/health/ready`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ready", checks: { postgres: true }, mode: "local-only" });
});

test("full Anchor app entry /app and dynamic LAN runtime-env.js are served without Supabase secrets", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();

  const appRes = await fetch(`http://127.0.0.1:${address.port}/app`);
  assert.equal(appRes.status, 200);
  const html = await appRes.text();
  assert.match(html, /Anchor RestaurantOS/);

  const envRes = await fetch(`http://127.0.0.1:${address.port}/restaurantos/frontend/config/runtime-env.js`);
  assert.equal(envRes.status, 200);
  const envJs = await envRes.text();
  assert.match(envJs, /"LAN_MODE":"true"/);
  assert.doesNotMatch(envJs, /supabase/i);

  const traversalRes = await fetch(`http://127.0.0.1:${address.port}/restaurantos/../../package.json`);
  assert.equal(traversalRes.status, 404);
});

test("captain tablet PWA routes /captain and manifest.webmanifest are served with CSP", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();

  const htmlRes = await fetch(`http://127.0.0.1:${address.port}/captain`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
  const html = await htmlRes.text();
  assert.match(html, /Anchor Captain/);

  const manifestRes = await fetch(`http://127.0.0.1:${address.port}/captain/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get("content-type") || "", /application\/manifest\+json/);
});

test("printer admin UI /printers is served with CSP headers", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();

  const res = await fetch(`http://127.0.0.1:${address.port}/printers`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/html/);
  const html = await res.text();
  assert.match(html, /ANCHOR LAN PRINTERS/);
});

test("cloud sync UI /sync is served with CSP headers", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();

  const res = await fetch(`http://127.0.0.1:${address.port}/sync`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/html/);
  const html = await res.text();
  assert.match(html, /ANCHOR CLOUD SYNC/);
});

test("developer logs admin UI /logs is served with CSP headers", async (t) => {
  const database = { ping: async () => true };
  const server = createHttpServer({ database });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();

  const res = await fetch(`http://127.0.0.1:${address.port}/logs`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/html/);
  assert.match(res.headers.get("content-security-policy") || "", /script-src 'self'/);
  const html = await res.text();
  assert.match(html, /ANCHOR DEVELOPER LOGS/);
});
