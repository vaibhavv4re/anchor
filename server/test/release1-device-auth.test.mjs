import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHttpServer } from "../src/server.mjs";
import { tokenHash } from "../src/security.mjs";

function createInMemoryDeviceDb() {
  const devices = new Map(); // device_id -> row
  const deviceSessions = new Map(); // token_hash -> row
  const auditEvents = [];
  const printers = new Map([
    ["prt_bar", { id: "prt_bar", tenant_id: "tenant_h0qc7wf", name: "Bar Printer", station: "BAR", transport: "WINDOWS_SPOOLER", target: "EPSON-BAR", agent_id: "BAR-PC", enabled: true }],
    ["prt_kit", { id: "prt_kit", tenant_id: "tenant_h0qc7wf", name: "Kitchen Printer", station: "KITCHEN", transport: "WINDOWS_SPOOLER", target: "EPSON-KIT", agent_id: "KIT-PC", enabled: true }]
  ]);
  const printJobs = new Map([
    ["pjob_bar_1", { id: "pjob_bar_1", tenant_id: "tenant_h0qc7wf", printer_id: "prt_bar", station: "BAR", document_type: "BOT", reference_id: "ord_1", escpos_base64: "G0A=", status: "QUEUED", attempts: 0, last_error: null }],
    ["pjob_kit_1", { id: "pjob_kit_1", tenant_id: "tenant_h0qc7wf", printer_id: "prt_kit", station: "KITCHEN", document_type: "KOT", reference_id: "ord_2", escpos_base64: "G0A=", status: "QUEUED", attempts: 0, last_error: null }]
  ]);

  const adminActor = {
    principal_type: "STAFF",
    session_id: "sess_admin",
    tenant_id: "tenant_h0qc7wf",
    staff_id: "staff_admin",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    name: "Admin",
    role_id: "role-admin",
    workspace: "admin",
    device_id: null,
    agent_id: null
  };

  const queryHandler = async (sql, params = []) => {
    const s = String(sql);

    if (s.includes("FROM anchor_local_sessions s JOIN anchor_local_staff")) {
      if (params[0] === tokenHash("admin-token")) return { rowCount: 1, rows: [adminActor] };
      return { rowCount: 0, rows: [] };
    }

    if (s.includes("FROM anchor_local_device_sessions ds") && s.includes("JOIN anchor_local_print_agents d")) {
      const sess = deviceSessions.get(params[0]);
      if (!sess || sess.revoked_at) return { rowCount: 0, rows: [] };
      const dev = [...devices.values()].find((d) => d.id === sess.device_record_id);
      if (!dev || dev.status !== "ACTIVE") return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [{
          principal_type: "PRINT_AGENT",
          session_id: sess.id,
          tenant_id: dev.tenant_id,
          staff_id: dev.id,
          expires_at: sess.expires_at,
          name: dev.agent_id,
          role_id: "role-print-agent",
          workspace: "printing",
          device_id: dev.device_id,
          agent_id: dev.agent_id
        }]
      };
    }

    if (s.includes("INSERT INTO anchor_local_print_agents")) {
      const [id, tenant_id, device_id, agent_id, hostname, credential_hash, created_by] = params;
      const existing = devices.get(device_id);
      const row = {
        id: existing ? existing.id : id,
        tenant_id,
        device_id,
        agent_id,
        hostname,
        credential_hash,
        status: "ACTIVE",
        created_by,
        created_at: new Date().toISOString()
      };
      devices.set(device_id, row);
      return { rowCount: 1, rows: [row] };
    }

    if (s.includes("UPDATE anchor_local_print_agents") && s.includes("SET credential_hash=$1")) {
      const [credHash, tenantId, deviceId] = params;
      const dev = devices.get(deviceId);
      if (!dev || dev.tenant_id !== tenantId) return { rowCount: 0, rows: [] };
      dev.credential_hash = credHash;
      dev.status = "ACTIVE";
      dev.revoked_at = null;
      dev.rotated_at = new Date().toISOString();
      return { rowCount: 1, rows: [dev] };
    }

    if (s.includes("UPDATE anchor_local_print_agents") && s.includes("SET status='REVOKED'")) {
      const [tenantId, deviceId] = params;
      const dev = devices.get(deviceId);
      if (!dev || dev.tenant_id !== tenantId) return { rowCount: 0, rows: [] };
      dev.status = "REVOKED";
      dev.revoked_at = new Date().toISOString();
      return { rowCount: 1, rows: [dev] };
    }

    if (s.includes("UPDATE anchor_local_print_agents") && s.includes("SET last_seen_at=NOW()")) {
      return { rowCount: 1, rows: [] };
    }

    if (s.includes("FROM anchor_local_print_agents WHERE device_id=$1")) {
      const dev = devices.get(params[0]);
      return dev ? { rowCount: 1, rows: [dev] } : { rowCount: 0, rows: [] };
    }

    if (s.includes("INSERT INTO anchor_local_device_sessions")) {
      const [id, tenant_id, device_record_id, tHash] = params;
      deviceSessions.set(tHash, {
        id,
        tenant_id,
        device_record_id,
        token_hash: tHash,
        revoked_at: null,
        expires_at: new Date(Date.now() + 3600_000).toISOString()
      });
      return { rowCount: 1, rows: [] };
    }

    if (s.includes("UPDATE anchor_local_device_sessions SET revoked_at=NOW()")) {
      const [tenantId, devRecordId] = params;
      for (const sess of deviceSessions.values()) {
        if (sess.tenant_id === tenantId && sess.device_record_id === devRecordId && !sess.revoked_at) {
          sess.revoked_at = new Date().toISOString();
        }
      }
      return { rowCount: 1, rows: [] };
    }

    if (s.includes("FROM anchor_local_print_jobs j") && s.includes("FOR UPDATE OF j SKIP LOCKED")) {
      const [tenantId, effectiveAgentId, isDevice] = params;
      const rows = [];
      for (const j of printJobs.values()) {
        if (j.tenant_id !== tenantId || j.status !== "QUEUED") continue;
        const p = printers.get(j.printer_id);
        if (!p || !p.enabled || p.transport !== "WINDOWS_SPOOLER") continue;
        if (isDevice) {
          if (String(p.agent_id || "").toLowerCase() !== String(effectiveAgentId || "").toLowerCase()) continue;
        }
        rows.push({
          ...j,
          printer_name: p.name,
          target: p.target,
          agent_id: p.agent_id
        });
      }
      return { rowCount: rows.length, rows };
    }

    if (s.includes("UPDATE anchor_local_print_jobs SET status='DISPATCHED'")) {
      for (const id of params[0]) {
        const j = printJobs.get(id);
        if (j) {
          j.status = "DISPATCHED";
          j.attempts += 1;
        }
      }
      return { rowCount: params[0].length, rows: [] };
    }

    if (s.includes("FROM anchor_local_print_jobs j") && s.includes("WHERE j.tenant_id=$1 AND j.id=$2 FOR UPDATE OF j")) {
      const j = printJobs.get(params[1]);
      if (!j || j.tenant_id !== params[0]) return { rowCount: 0, rows: [] };
      const p = printers.get(j.printer_id);
      return { rowCount: 1, rows: [{ id: j.id, printer_id: j.printer_id, agent_id: p?.agent_id || null }] };
    }

    if (s.includes("UPDATE anchor_local_print_jobs") && s.includes("SET status=$1,last_error=$2")) {
      const [status, lastError, tenantId, jobId] = params;
      const j = printJobs.get(jobId);
      if (!j || j.tenant_id !== tenantId) return { rowCount: 0, rows: [] };
      j.status = status;
      j.last_error = lastError;
      return { rowCount: 1, rows: [{ id: j.id, printer_id: j.printer_id, station: j.station, status: j.status, last_error: j.last_error }] };
    }

    if (s.includes("INSERT INTO anchor_audit_events")) {
      auditEvents.push({ sql: s, params });
      return { rowCount: 1, rows: [] };
    }

    return { rowCount: 0, rows: [] };
  };

  return {
    auditEvents,
    ping: async () => true,
    query: queryHandler,
    transaction: async (fn) => fn({ query: queryHandler })
  };
}

async function startServer(t, db) {
  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

test("print-agent device lifecycle: valid auth, scope isolation, printer binding, rotation, and revocation", async (t) => {
  const db = createInMemoryDeviceDb();
  const baseUrl = await startServer(t, db);
  const adminHeaders = { Authorization: "Bearer admin-token", "Content-Type": "application/json" };

  // 1. Register dedicated print-agent device
  const regRes = await fetch(`${baseUrl}/api/print-agents/register`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ deviceId: "dev-bar-01", agentId: "BAR-PC", hostname: "BAR-PC" })
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();
  assert.equal(regBody.device.deviceId, "dev-bar-01");
  assert.ok(regBody.deviceSecret && regBody.deviceSecret.length >= 16);
  const initialSecret = regBody.deviceSecret;

  // 2. Invalid device credential is rejected
  const badAuthRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev-bar-01", deviceSecret: "wrong-secret-0000000000" })
  });
  assert.equal(badAuthRes.status, 401);

  // 3. Valid registered device authenticates
  const authRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev-bar-01", deviceSecret: initialSecret })
  });
  assert.equal(authRes.status, 200);
  const authBody = await authRes.json();
  assert.equal(authBody.device.principalType, "PRINT_AGENT");
  const deviceHeaders = { Authorization: `Bearer ${authBody.token}`, "Content-Type": "application/json" };

  // 4. Device accessing billing/collections/staff APIs is denied with 403
  const billingRes = await fetch(`${baseUrl}/api/reports/cashier`, { headers: deviceHeaders });
  assert.equal(billingRes.status, 403);
  const colRes = await fetch(`${baseUrl}/api/collections/retail_sales`, { headers: deviceHeaders });
  assert.equal(colRes.status, 403);
  const staffRes = await fetch(`${baseUrl}/api/staff`, { headers: deviceHeaders });
  assert.equal(staffRes.status, 403);

  // 5. Device cannot claim another agent's jobs and only receives its own printer's jobs
  const mismatchRes = await fetch(`${baseUrl}/api/print-jobs/pending?agentId=KIT-PC`, { headers: deviceHeaders });
  assert.equal(mismatchRes.status, 403);

  const pendingRes = await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: deviceHeaders });
  assert.equal(pendingRes.status, 200);
  const pendingBody = await pendingRes.json();
  assert.equal(pendingBody.jobs.length, 1);
  assert.equal(pendingBody.jobs[0].id, "pjob_bar_1");

  // Device cannot ack another printer's job
  const otherAckRes = await fetch(`${baseUrl}/api/print-jobs/pjob_kit_1/ack`, {
    method: "POST",
    headers: deviceHeaders,
    body: JSON.stringify({ status: "PRINTED" })
  });
  assert.equal(otherAckRes.status, 403);

  // Device can ack its own job
  const ownAckRes = await fetch(`${baseUrl}/api/print-jobs/pjob_bar_1/ack`, {
    method: "POST",
    headers: deviceHeaders,
    body: JSON.stringify({ status: "PRINTED" })
  });
  assert.equal(ownAckRes.status, 200);

  // 6. Credential rotation invalidates old secret and old session
  const rotRes = await fetch(`${baseUrl}/api/print-agents/dev-bar-01/rotate`, {
    method: "POST",
    headers: adminHeaders
  });
  assert.equal(rotRes.status, 200);
  const rotBody = await rotRes.json();
  assert.notEqual(rotBody.deviceSecret, initialSecret);

  const staleSessionRes = await fetch(`${baseUrl}/api/print-jobs/pending`, { headers: deviceHeaders });
  assert.equal(staleSessionRes.status, 401);

  const oldSecretRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev-bar-01", deviceSecret: initialSecret })
  });
  assert.equal(oldSecretRes.status, 401);

  const newAuthRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev-bar-01", deviceSecret: rotBody.deviceSecret })
  });
  assert.equal(newAuthRes.status, 200);
  const newAuthBody = await newAuthRes.json();

  // 7. Revocation rejects both existing sessions and new auth attempts
  const revRes = await fetch(`${baseUrl}/api/print-agents/dev-bar-01/revoke`, {
    method: "POST",
    headers: adminHeaders
  });
  assert.equal(revRes.status, 200);

  const revokedSessionRes = await fetch(`${baseUrl}/api/print-jobs/pending`, {
    headers: { Authorization: `Bearer ${newAuthBody.token}` }
  });
  assert.equal(revokedSessionRes.status, 401);

  const revokedAuthRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev-bar-01", deviceSecret: rotBody.deviceSecret })
  });
  assert.equal(revokedAuthRes.status, 403);
});

test("Windows print-agent scripts contain no staff PINs and use DPAPI + device auth", () => {
  const installer = readFileSync(new URL("../ops/install-print-agent-task.ps1", import.meta.url), "utf8");
  const agent = readFileSync(new URL("../agent/print-agent.ps1", import.meta.url), "utf8");

  assert.doesNotMatch(installer, /\$Pin\b|ANCHOR_PRINT_PIN/i);
  assert.doesNotMatch(agent, /\$Pin\b|ANCHOR_PRINT_PIN|\/api\/auth\/login/i);
  assert.match(installer, /ConvertFrom-SecureString/);
  assert.match(installer, /New-ScheduledTaskPrincipal/);
  assert.match(installer, /SetAccessRuleProtection/);
  assert.match(agent, /ConvertTo-SecureString/);
  assert.match(agent, /\/api\/print-agents\/auth/);
});
