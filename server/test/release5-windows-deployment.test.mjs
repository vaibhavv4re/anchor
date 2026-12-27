import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHttpServer } from "../src/server.mjs";
import { generateDeviceSecret, hashSecret, tokenHash } from "../src/security.mjs";

test("compatibility endpoint, /api/system/diagnostics RBAC, and print-agent version enforcement", async (t) => {
  const devSecret = generateDeviceSecret();
  const devHash = await hashSecret(devSecret);

  const db = {
    ping: async () => true,
    query: async (sql, params = []) => {
      const s = String(sql);
      if (s.includes("FROM anchor_schema_migrations")) {
        return { rowCount: 1, rows: [{ version: "016_printing_reliability" }] };
      }
      if (s.includes("FROM anchor_local_sessions s JOIN anchor_local_staff")) {
        if (params[0] === tokenHash("mgr-tok")) {
          return {
            rowCount: 1,
            rows: [{
              principal_type: "STAFF", session_id: "s1", tenant_id: "t1", staff_id: "m1",
              expires_at: new Date(Date.now() + 3600_000).toISOString(), name: "Mgr", role_id: "role-manager", workspace: "admin"
            }]
          };
        }
        if (params[0] === tokenHash("waiter-tok")) {
          return {
            rowCount: 1,
            rows: [{
              principal_type: "STAFF", session_id: "s2", tenant_id: "t1", staff_id: "w1",
              expires_at: new Date(Date.now() + 3600_000).toISOString(), name: "Waiter", role_id: "role-waiter", workspace: "floor"
            }]
          };
        }
        return { rowCount: 0, rows: [] };
      }
      if (s.includes("FROM anchor_local_print_agents WHERE device_id=$1")) {
        return {
          rowCount: 1,
          rows: [{ id: "pa1", tenant_id: "t1", device_id: "dev1", agent_id: "KIT-PC", credential_hash: devHash, status: "ACTIVE" }]
        };
      }
      return { rowCount: 1, rows: [] };
    }
  };

  const server = createHttpServer({ database: db });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. /health/compatibility
  const compatRes = await fetch(`${baseUrl}/health/compatibility`);
  assert.equal(compatRes.status, 200);
  const compat = await compatRes.json();
  assert.equal(compat.schemaVersion, "016_printing_reliability");
  assert.ok(compat.serverVersion && compat.minAgentVersion && compat.minClientVersion);

  // 2. /api/system/diagnostics RBAC
  const waiterDiag = await fetch(`${baseUrl}/api/system/diagnostics`, { headers: { Authorization: "Bearer waiter-tok" } });
  assert.equal(waiterDiag.status, 403);

  const mgrDiag = await fetch(`${baseUrl}/api/system/diagnostics`, { headers: { Authorization: "Bearer mgr-tok" } });
  assert.equal(mgrDiag.status, 200);
  const diagBody = await mgrDiag.json();
  assert.equal(diagBody.postgresOk, true);
  assert.equal(diagBody.schemaVersion, "016_printing_reliability");

  // 3. Outdated print-agent rejected with 426; valid print-agent accepted with compatibility info
  const oldAgentRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev1", deviceSecret: devSecret, agentVersion: "0.9.0" })
  });
  assert.equal(oldAgentRes.status, 426);
  assert.equal((await oldAgentRes.json()).error, "AGENT_VERSION_UNSUPPORTED");

  const okAgentRes = await fetch(`${baseUrl}/api/print-agents/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: "dev1", deviceSecret: devSecret, agentVersion: "1.1.0" })
  });
  assert.equal(okAgentRes.status, 200);
  const okBody = await okAgentRes.json();
  assert.ok(okBody.compatibility.minAgentVersion);
});

test("Windows deployment & recovery scripts satisfy boot-retry, LocalSubnet, service restart, and SHA-256 restore contracts", () => {
  const agent = readFileSync(new URL("../agent/print-agent.ps1", import.meta.url), "utf8");
  const firewall = readFileSync(new URL("../ops/setup-firewall.ps1", import.meta.url), "utf8");
  const enableLan = readFileSync(new URL("../ops/enable-lan-access.ps1", import.meta.url), "utf8");
  const startSrv = readFileSync(new URL("../ops/start-anchor-lan.ps1", import.meta.url), "utf8");
  const srvTask = readFileSync(new URL("../ops/install-server-task.ps1", import.meta.url), "utf8");
  const restore = readFileSync(new URL("../ops/restore-postgres.ps1", import.meta.url), "utf8");
  const upgrade = readFileSync(new URL("../ops/upgrade-anchor-lan.ps1", import.meta.url), "utf8");
  const backupTask = readFileSync(new URL("../ops/install-backup-task.ps1", import.meta.url), "utf8");
  const diagnose = readFileSync(new URL("../ops/diagnose-anchor-lan.ps1", import.meta.url), "utf8");

  // Print-agent boot retry inside while ($true) with backoff & version reporting
  assert.match(agent, /\$AgentVersion\s*=\s*'1\.1\.0'/);
  assert.match(agent, /if\s*\(-not\s*\$script:token\)/);
  assert.match(agent, /\$backoffSeconds\s*=\s*\[Math\]::Min/);
  assert.doesNotMatch(agent, /Write-Host.*\$DeviceSecret|Write-Warning.*\$DeviceSecret/);

  // Explicit LAN enablement & LocalSubnet firewall
  assert.match(firewall, /-RemoteAddress\s+LocalSubnet/);
  assert.match(firewall, /-Profile\s+Private/);
  assert.match(enableLan, /Explicit action required/);
  assert.match(enableLan, /Test-PrivateIpv4/);

  // Server startup supervision & task registration
  assert.match(startSrv, /pg_isready\.exe/);
  assert.match(startSrv, /Start-Process\s+-FilePath\s+\$NodeExe/);
  // The supervisor must remain alive as a watchdog instead of waiting on a
  // detached Node process. Any unexpected exit must fail the task so Task
  // Scheduler can apply its configured restart policy.
  assert.match(startSrv, /-PassThru/);
  assert.doesNotMatch(startSrv, /-Wait\s*`\r?\n\s*-PassThru/);
  assert.match(startSrv, /while\s*\(\$true\)/);
  assert.match(startSrv, /HTTP health probe failed/);
  assert.match(startSrv, /exit\s+1/);
  assert.match(startSrv, /-RedirectStandardOutput/);
  assert.match(startSrv, /-RedirectStandardError/);
  assert.match(srvTask, /New-ScheduledTaskTrigger\s+-AtStartup/);
  assert.match(srvTask, /-MultipleInstances\s+IgnoreNew/);
  assert.match(srvTask, /-RestartCount\s+999/);
  assert.match(srvTask, /\$env:USERPROFILE/);
  assert.match(srvTask, /-NodeExe/);

  // Backup/restore SHA-256, pg_restore --list, server stop, pre-restore preservation, upgrade write-window lock, and diagnostics
  assert.match(restore, /SHA-256 checksum mismatch/);
  assert.match(restore, /pg_restore --list/);
  assert.match(restore, /Stop-ScheduledTask/);
  assert.match(restore, /pg_terminate_backend/);
  assert.match(restore, /\[LIMITATION\]/);
  assert.match(restore, /pre_restore_preserved/);
  assert.match(upgrade, /Stop-ScheduledTask/);
  assert.match(upgrade, /pg_terminate_backend/);
  assert.match(upgrade, /preUpgradeDump/);
  assert.match(backupTask, /New-ScheduledTaskTrigger\s+-Daily/);
  assert.match(diagnose, /\/health\/compatibility/);
});
