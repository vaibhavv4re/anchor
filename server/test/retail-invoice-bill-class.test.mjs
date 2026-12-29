import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase } from "../src/database.mjs";
import { createHttpServer } from "../src/server.mjs";
import { issueToken } from "../src/security.mjs";

test("Retail workspace can create a RETAIL invoice without violating bill_class constraint", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return t.skip("DATABASE_URL not set");

  const probe = new pg.Pool({ connectionString: dbUrl });
  try { await probe.query("SELECT 1"); }
  catch { await probe.end().catch(() => {}); return t.skip("Local PostgreSQL not reachable"); }
  await probe.end();

  const suffix = randomUUID().slice(0, 8);
  const schemaName = `retail_invoice_${suffix}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl });
  await adminPool.query(`CREATE SCHEMA ${schemaName}`);
  const scopedUrl = `${dbUrl}${dbUrl.includes("?") ? "&" : "?"}options=-csearch_path%3D${schemaName}`;
  const db = createDatabase(scopedUrl);

  t.after(async () => {
    await db.close().catch(() => {});
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
  });

  await db.migrate();
  const tenantId = `tenant_retail_${suffix}`;
  const staffId = `staff_retail_${suffix}`;
  const auth = issueToken();
  await db.query("INSERT INTO anchor_local_tenants (id,name,legal_name) VALUES ($1,'Retail Invoice Test','Retail Invoice Test LLP')", [tenantId]);
  await db.query("INSERT INTO anchor_local_staff (id,tenant_id,name,role_id,workspace,pin_hash,status) VALUES ($1,$2,'Retail Manager','role-retail-manager','retail','scrypt$00$00','ACTIVE')", [staffId, tenantId]);
  await db.query("INSERT INTO anchor_local_sessions (id,tenant_id,staff_id,token_hash,expires_at) VALUES ($1,$2,$3,$4,NOW()+INTERVAL '2 hours')", [randomUUID(), tenantId, staffId, auth.hash]);

  const server = createHttpServer({ database: db, config: { host: "127.0.0.1", port: 0, appVersion: "test" } });
  const baseUrl = await new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`${baseUrl}/api/invoices`, {
    method: "POST",
    headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: `inv_retail_${suffix}`,
      businessUnit: "RETAIL",
      billClass: "RETAIL",
      invoiceNumber: `INV/26-27/TEST-${suffix}R`,
      grandTotal: 1104,
      status: "ISSUED",
      items: [{ name: "Kingfisher Mild (650 ml)", quantity: 1, price: 1104 }]
    })
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  assert.equal(payload.invoice.billClass, "RETAIL");
  const stored = await db.query("SELECT bill_class,grand_total FROM anchor_local_invoices WHERE tenant_id=$1 AND id=$2", [tenantId, `inv_retail_${suffix}`]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].bill_class, "RETAIL");
  assert.equal(Number(stored.rows[0].grand_total), 1104);
});
