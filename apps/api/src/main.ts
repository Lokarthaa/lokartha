import { FixtureEkyc } from "./adapters/ekyc";
import { createApp } from "./app";
import { PrivyAuthVerifier } from "./auth/verifier";
import { chainClients } from "./chain/clients";
import { LOCAL_CHAIN_ID } from "./chain/dev-keys";
import { verifyChainSetup } from "./chain/startup";
import { systemClock } from "./clock";
import { type ApiConfig, loadConfig } from "./config";
import { createDb, type Db } from "./db/client";
import { checkDbLogin } from "./db/login-check";
import { logger } from "./logger";
import { createHandlerRegistry } from "./relayer/handlers";
import { registerJobHandlers } from "./relayer/register";
import { startRelayerWorker } from "./relayer/worker";
import { reconcileSimChain } from "./services/sim-chain";
import { createApiClock } from "./services/sim-clock";

async function start(): Promise<void> {
  let config: ApiConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const clients = chainClients(config.chain);
  try {
    await verifyChainSetup(config.chain, clients.public);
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
    if (!config.allowUnsafeDbLogin) process.exit(1);
  }
  // The API's clock for the loan cycle: the system time, plus the simulated
  // offset only when ALLOW_SIM_CLOCK allows it. Token checks always keep the
  // system clock, because tokens are issued in real time.
  const { clock, simClock } = await createApiClock(db, {
    enabled: config.allowSimClock,
    base: systemClock,
    warn: (event, fields) => logger.warn(event, fields),
  });
  if (simClock && config.chain.chainId === LOCAL_CHAIN_ID) {
    // The local chain may have been restarted or advanced on its own.
    try {
      await reconcileSimChain({ db, clock: simClock, client: clients.public });
    } catch (error) {
      logger.warn("sim_chain_reconcile_failed", {
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  const app = createApp({
    config,
    clock,
    ...(simClock ? { simClock } : {}),
    db,
    ...(icsDb ? { icsDb } : {}),
    auth,
    ekyc: new FixtureEkyc(),
  });
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    // A simulated advance that runs its days can take minutes; Bun's default
    // idle timeout (10 seconds) would cut it off. 255 is Bun's largest.
    idleTimeout: 255,
    fetch: app.fetch,
  });
  logger.info("api_listening", { url: server.url.toString() });
  const handlers = createHandlerRegistry();
  registerJobHandlers(handlers, config.chain.deployments, clock);
  const worker = startRelayerWorker(
    {
      db,
      clients,
      clock,
      handlers,
      confirmations: config.chainConfirmations,
    },
    config.relayerPollMs,
    config.sweepIntervalMs,
  );
  // Let a drain in progress finish before the process goes away.
  const shutdown = (): void => {
    void worker.stop().finally(() => {
      server.stop();
      process.exit(0);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

await start();
