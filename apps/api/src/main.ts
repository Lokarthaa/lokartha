import { FixtureEkyc } from "./adapters/ekyc";
import { createApp } from "./app";
import { PrivyAuthVerifier } from "./auth/verifier";
import { systemClock } from "./clock";
import { type ApiConfig, loadConfig } from "./config";
import { createDb } from "./db/client";
import { logger } from "./logger";

async function start(): Promise<void> {
  let config: ApiConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const auth = new PrivyAuthVerifier(
    config.privyAppId,
    config.privyVerificationKey,
    systemClock,
  );
  try {
    await auth.ready();
  } catch {
    console.error("PRIVY_VERIFICATION_KEY is not a valid ES256 public key");
    process.exit(1);
  }
  const app = createApp({
    config,
    clock: systemClock,
    db: createDb(config.databaseUrl),
    ...(config.databaseUrlIcs
      ? { icsDb: createDb(config.databaseUrlIcs) }
      : {}),
    auth,
    ekyc: new FixtureEkyc(),
  });
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: app.fetch,
  });
  logger.info("api_listening", { url: server.url.toString() });
}

await start();
