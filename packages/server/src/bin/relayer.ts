/**
 * The relayer worker: sends queued contract calls and confirms them. It runs
 * as its own long-lived process next to the Next.js app, which only queues.
 *
 *   bun run relayer   (from the repository root)
 */
import { privateKeyToAccount } from "viem/accounts";
import { chainClients } from "../chain/clients";
import { systemClock } from "../clock";
import { logger } from "../logger";
import { createHandlerRegistry } from "../relayer/handlers";
import { registerJobHandlers } from "../relayer/register";
import { startRelayerWorker } from "../relayer/worker";
import { runtime } from "../runtime";
import {
  directBookGateway,
  directChainOf,
  reconcileDirectChain,
} from "../services/direct-chain";
import { poolChainOf, syncPoolLoans } from "../services/pool-chain";

/** How often the level 1 mirror is checked against the contract. */
const RECONCILE_MS = 60_000;
/** How often new koperasi repayments are queued for their pool. */
const POOL_SYNC_MS = 10_000;

const { config, db } = await runtime();
const clients = chainClients(config.chain);
const handlers = createHandlerRegistry();
// The mirror's handlers are always there, so jobs queued before the flag was
// turned off still finish.
registerJobHandlers(
  handlers,
  config.chain.deployments,
  privateKeyToAccount(config.chain.keys.bridge).address,
);
const worker = startRelayerWorker(
  { db, clients, clock: systemClock, handlers },
  config.relayerPollMs,
);
logger.info("relayer_started", { pollMs: config.relayerPollMs });

// DIRECT_ONCHAIN: keep `chain_status` in line with DirectLoanBook.
const directChain = directChainOf(config);
let reconciling = false;
const reconciler = directChain
  ? setInterval(() => {
      if (reconciling) return;
      reconciling = true;
      reconcileDirectChain(
        db,
        directChain,
        directBookGateway(clients.public),
        systemClock.nowMs(),
      )
        .then((result) => {
          if (result.updated > 0)
            logger.info("direct_chain_reconciled", result);
        })
        .catch((error: unknown) => {
          logger.error("direct_chain_reconcile_failed", {
            errorName: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          reconciling = false;
        });
    }, RECONCILE_MS)
  : undefined;

// POOL_ONCHAIN: queue the repayments the ledger took since the last pass.
const poolChain = poolChainOf(config);
let syncing = false;
const poolSync = poolChain
  ? setInterval(() => {
      if (syncing) return;
      syncing = true;
      syncPoolLoans(db, poolChain)
        .catch((error: unknown) => {
          logger.error("pool_chain_sync_failed", {
            errorName: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          syncing = false;
        });
    }, POOL_SYNC_MS)
  : undefined;

// Let a drain in progress finish before the process goes away.
const shutdown = (): void => {
  if (reconciler) clearInterval(reconciler);
  if (poolSync) clearInterval(poolSync);
  void worker.stop().finally(() => process.exit(0));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
