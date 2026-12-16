import fs from "node:fs/promises";
import path from "node:path";
import { createIsolatedTestEnvironment, redactSecrets } from "./harness/environment.mjs";
import { cleanupIsolatedTestEnvironment } from "./harness/cleanup.mjs";
import { seedRestaurant } from "./harness/seedRestaurant.mjs";
import { createVirtualPrintAgent } from "./harness/virtualPrintAgent.mjs";
import { createBrowserPool } from "./harness/browserPool.mjs";
import { reconcileTenantState } from "./harness/reconciler.mjs";
import { runSmokeShift } from "./suites/smoke-shift.mjs";
import { runSuite1AuthRbac } from "./suites/suite1-auth-rbac.mjs";
import { runSuite2OrderLifecycle } from "./suites/suite2-order-lifecycle.mjs";
import { runSuite3Inventory } from "./suites/suite3-inventory.mjs";
import { runSuite4BillingSettlement } from "./suites/suite4-billing-settlement.mjs";
import { runSuite5CashRegister } from "./suites/suite5-cash-register.mjs";
import { runSuite6Realtime } from "./suites/suite6-realtime.mjs";
import { runSuite7Printing } from "./suites/suite7-printing.mjs";
import { runSuite8OfflineSync } from "./suites/suite8-offline-sync.mjs";

function parseArgs(argv) {
  const opts = { seed: 4242, suite: "all" };
  for (const arg of argv) {
    if (arg.startsWith("--seed=")) opts.seed = Number(arg.slice(7)) || 4242;
    if (arg.startsWith("--suite=")) opts.suite = arg.slice(8);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = await createIsolatedTestEnvironment({ seed: opts.seed });
  const reportDir = path.resolve("e2e", "reports", env.runId);
  await fs.mkdir(reportDir, { recursive: true });

  let browserPool = null;
  let seeded = null;
  let beforeSnapshot = null;
  let afterReconciliation = null;
  let cleanupResult = null;
  const results = [];
  const defects = [];

  try {
    seeded = await seedRestaurant(env, { seed: opts.seed });
    beforeSnapshot = await reconcileTenantState(env.database, seeded.tenantId);

    const printAgent = createVirtualPrintAgent({
      baseUrl: env.baseUrl,
      deviceId: seeded.printAgent.deviceId,
      deviceSecret: seeded.printAgent.deviceSecret
    });

    browserPool = await createBrowserPool({ reportDir });

    const allSuites = [
      { name: "smoke-shift", fn: runSmokeShift },
      { name: "suite1-auth-rbac", fn: runSuite1AuthRbac },
      { name: "suite2-order-lifecycle", fn: runSuite2OrderLifecycle },
      { name: "suite3-inventory", fn: runSuite3Inventory },
      { name: "suite4-billing-settlement", fn: runSuite4BillingSettlement },
      { name: "suite5-cash-register", fn: runSuite5CashRegister },
      { name: "suite6-realtime", fn: runSuite6Realtime },
      { name: "suite7-printing", fn: runSuite7Printing },
      { name: "suite8-offline-sync", fn: runSuite8OfflineSync }
    ];
    const suitesToRun = opts.suite === "all"
      ? allSuites
      : allSuites.filter((s) =>
          s.name === opts.suite ||
          (opts.suite === "smoke" && s.name === "smoke-shift") ||
          (opts.suite === "suite1" && s.name === "suite1-auth-rbac") ||
          (opts.suite === "suite2" && s.name === "suite2-order-lifecycle") ||
          (opts.suite === "suite3" && s.name === "suite3-inventory") ||
          (opts.suite === "suite4" && s.name === "suite4-billing-settlement") ||
          (opts.suite === "suite5" && s.name === "suite5-cash-register") ||
          (opts.suite === "suite6" && s.name === "suite6-realtime") ||
          (opts.suite === "suite7" && s.name === "suite7-printing") ||
          (opts.suite === "suite8" && s.name === "suite8-offline-sync")
        );
    if (!suitesToRun.length) {
      throw new Error(`UNKNOWN_SUITE: "${opts.suite}"`);
    }
    for (const suite of suitesToRun) {
      try {
        const res = await suite.fn({ env, seeded, browserPool, printAgent });
        results.push(res);
      } catch (err) {
        const shots = [];
        for (const role of ["captainA", "captainB", "kitchen", "bar", "cashier"]) {
          const s = await browserPool.captureScreenshot(role, `${suite.name}_fail`).catch(() => null);
          if (s) shots.push(s);
        }
        results.push({ name: suite.name, status: "FAILED", error: err.message });
        defects.push({
          suite: suite.name,
          category: "APPLICATION_OR_WORKFLOW_FAILURE",
          severity: "CRITICAL",
          message: err.message,
          stack: err.stack,
          screenshots: shots
        });
      }
    }

    afterReconciliation = await reconcileTenantState(env.database, seeded.tenantId);
    if (!afterReconciliation.ok) {
      for (const d of afterReconciliation.defects) {
        defects.push({ suite: "reconciler", category: "RECONCILIATION_FAILURE", ...d });
      }
    }

    const consoleErrs = browserPool.getConsoleErrors();
    const errorsByContext = { captainA: 0, captainB: 0, kitchen: 0, bar: 0, cashier: 0 };
    const errorsByCategory = { UNEXPECTED_403: 0, CSP_VIOLATION: 0, UNCAUGHT_PAGE_ERROR: 0, CONSOLE_ERROR: 0 };
    for (const err of consoleErrs) {
      errorsByContext[err.role] = (errorsByContext[err.role] || 0) + 1;
      errorsByCategory[err.category] = (errorsByCategory[err.category] || 0) + 1;
    }
    if (consoleErrs.length > 0) {
      defects.push({
        suite: "browser-console",
        category: "CLIENT_RUNTIME_ERROR",
        severity: "MAJOR",
        message: `${consoleErrs.length} browser console/page error(s) observed`,
        errorsByContext,
        errorsByCategory,
        details: consoleErrs
      });
    }

    const report = {
      runId: env.runId,
      seed: opts.seed,
      schemaName: env.schemaName,
      tenantId: seeded.tenantId,
      generatedAt: new Date().toISOString(),
      summary: {
        passed: results.filter((r) => r.status === "PASSED").length,
        failed: results.filter((r) => r.status === "FAILED").length,
        defectsCount: defects.length,
        reconciled: afterReconciliation.ok,
        errorsByContext,
        errorsByCategory
      },
      results,
      defects,
      reconciliation: {
        before: beforeSnapshot.snapshot,
        after: afterReconciliation.snapshot
      },
      apiTrace: redactSecrets(browserPool.getApiTrace()),
      printAgentTrace: redactSecrets(printAgent.getTrace()),
      screenshots: browserPool.getScreenshots(),
      serverLogs: env.serverLogs
    };

    const mdLines = [
      `# Anchor Restaurant Simulation Report — ${env.runId}`,
      `- **Seed:** \`${opts.seed}\``,
      `- **Isolated Schema:** \`${env.schemaName}\``,
      `- **Tenant:** \`${seeded.tenantId}\``,
      `- **Suites Passed:** ${report.summary.passed} | **Failed:** ${report.summary.failed}`,
      `- **Independent Reconciliation:** ${afterReconciliation.ok ? "RECONCILED" : "FAILED"}`,
      `- **Defects:** ${defects.length}`,
      "",
      "## Suite Results",
      ...results.map((r) => `- **${r.name}**: ${r.status}${r.error ? ` — ${r.error}` : ""}`),
      ""
    ];
    if (defects.length) {
      mdLines.push("## Defects", ...defects.map((d) => `- [${d.severity}] **${d.area || d.suite}**: ${d.message}`), "");
    }

    await fs.writeFile(path.join(reportDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
    await fs.writeFile(path.join(reportDir, "report.md"), mdLines.join("\n"), "utf8");
  } finally {
    if (browserPool) await browserPool.close();
    cleanupResult = await cleanupIsolatedTestEnvironment(env);
    if (!cleanupResult.verified) {
      defects.push({
        suite: "cleanup",
        category: "HARNESS_CLEANUP_FAILURE",
        severity: "CRITICAL",
        message: `Failed to verify drop of schema ${env.schemaName}`
      });
    }
  }

  console.log(JSON.stringify({
    ok: defects.length === 0 && cleanupResult?.verified === true,
    runId: env.runId,
    seed: opts.seed,
    reportDir,
    passed: results.filter((r) => r.status === "PASSED").length,
    failed: results.filter((r) => r.status === "FAILED").length,
    defectsCount: defects.length,
    errorsByContext: (() => {
      const m = { captainA: 0, captainB: 0, kitchen: 0, bar: 0, cashier: 0 };
      for (const e of browserPool?.getConsoleErrors?.() || []) m[e.role] = (m[e.role] || 0) + 1;
      return m;
    })(),
    cleanupVerified: cleanupResult?.verified === true
  }));

  if (defects.length > 0 || !cleanupResult?.verified) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[e2e] fatal error:", err);
  process.exitCode = 1;
});
