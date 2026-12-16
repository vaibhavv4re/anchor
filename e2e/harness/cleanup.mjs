import { createDatabase } from "../../server/src/database.mjs";

export async function cleanupIsolatedTestEnvironment(env) {
  if (!env) return { cleaned: false, verified: false, reason: "NO_ENV" };
  const { schemaName, rawDatabaseUrl, database, server, restoreConsole } = env;

  if (!schemaName || !schemaName.startsWith("e2e_sim_") || schemaName === "public") {
    throw new Error(`CLEANUP_SAFETY_ABORT: Refusing to drop non-E2E schema "${schemaName}".`);
  }

  try {
    if (typeof restoreConsole === "function") restoreConsole();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (database) {
      await database.close();
    }
  } finally {
    const adminDb = createDatabase(rawDatabaseUrl);
    try {
      await adminDb.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      const check = await adminDb.query(
        "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
        [schemaName]
      );
      const verified = check.rowCount === 0;
      return { cleaned: true, verified, schemaName };
    } finally {
      await adminDb.close();
    }
  }
}
