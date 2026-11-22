/**
 * The relayer worker: sends queued contract calls and confirms them. It runs
 * as its own long-lived process next to the Next.js app, which only queues.
 *
 *   bun run relayer   (from the repository root)
 */
import { chainClients } from "../chain/clients";
import { systemClock } from "../clock";
import { logger } from "../logger";
import { createHandlerRegistry } from "../relayer/handlers";
import { registerJobHandlers } from "../relayer/register";
import { startRelayerWorker } from "../relayer/worker";
import { runtime } from "../runtime";

const { config, db } = await runtime();
const handlers = createHandlerRegistry();
registerJobHandlers(handlers, config.chain.deployments);
const worker = startRelayerWorker(
  { db, clients: chainClients(config.chain), clock: systemClock, handlers },
  config.relayerPollMs,
);
logger.info("relayer_started", { pollMs: config.relayerPollMs });

// Let a drain in progress finish before the process goes away.
const shutdown = (): void => {
  void worker.stop().finally(() => process.exit(0));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
