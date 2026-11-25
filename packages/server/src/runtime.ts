import { FixtureEkyc } from "./adapters/ekyc";
import { createApp } from "./app";
import { PrivyAuthVerifier, privyJwks } from "./auth/verifier";
import { systemClock } from "./clock";
import { type ApiConfig, loadConfig } from "./config";
import { createDb, type Db } from "./db/client";
import { checkDbLogin } from "./db/login-check";
import { logger } from "./logger";
import type { App } from "./router";

export interface Runtime {
  config: ApiConfig;
  db: Db;
  app: App;
}

let pending: Promise<Runtime> | undefined;

async function boot(): Promise<Runtime> {
  const config = loadConfig(process.env);
  const auth = new PrivyAuthVerifier(
    config.privyAppId,
    config.privyVerificationKey ?? privyJwks(config.privyAppId),
    systemClock,
  );
  await auth.ready();
  const db = createDb(config.databaseUrl);
  const icsDb = config.databaseUrlIcs
    ? createDb(config.databaseUrlIcs)
    : undefined;
  const logins: [string, Db][] = [["api", db]];
  if (icsDb) logins.push(["ics", icsDb]);
  for (const [name, connection] of logins) {
    const problems = await checkDbLogin(connection);
    if (problems.length === 0) continue;
    logger.error("db_login_unsafe", {
      connection: name,
      problems: problems.join(","),
      allowed: config.allowUnsafeDbLogin,
    });
    if (!config.allowUnsafeDbLogin) {
      throw new Error(
        `unsafe database login for ${name}: ${problems.join(",")}`,
      );
    }
  }
  const app = createApp({
    config,
    clock: systemClock,
    db,
    ...(icsDb ? { icsDb } : {}),
    auth,
    ekyc: new FixtureEkyc(),
  });
  return { config, db, app };
}

/**
 * The process-wide API: configuration from the environment, the database
 * pools and the router. Built once on first use; a failed boot is retried on
 * the next call.
 */
export function runtime(): Promise<Runtime> {
  pending ??= boot().catch((error: unknown) => {
    pending = undefined;
    throw error;
  });
  return pending;
}
