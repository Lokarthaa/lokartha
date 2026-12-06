import { privateKeyToAccount } from "viem/accounts";
import { chainClients } from "../chain/clients";
import { systemClock } from "../clock";
import { logger } from "../logger";
import { runtime } from "../runtime";
import {
  directBookGateway,
  directChainOf,
  reconcileDirectChain,
} from "../services/direct-chain";
import { poolChainOf, syncPoolLoans } from "../services/pool-chain";
import { drain, type RelayerDeps } from "./drain";
import { createHandlerRegistry } from "./handlers";
import { reconcilePoolsSafely } from "./pool-reconciliation";
import { registerJobHandlers } from "./register";

/**
 * One relayer pass inside a serverless function, for hosts without a
 * long-lived worker (Vercel): send what is queued, then line the mirror up
 * with the book and, when due, check the koperasi pools. It stops between jobs
 * once `budgetMs` is spent; a drain already running elsewhere makes it a no-op.
 */
export async function relayOnce(budgetMs: number): Promise<void> {
  const { config, db } = await runtime();
  const clients = chainClients(config.chain);
  const handlers = createHandlerRegistry();
  registerJobHandlers(
    handlers,
    config.chain.deployments,
    privateKeyToAccount(config.chain.keys.bridge).address,
  );
  const deps: RelayerDeps = {
    db,
    clients,
    clock: systemClock,
    handlers,
    signal: AbortSignal.timeout(budgetMs),
  };
  try {
    // POOL_ONCHAIN: queue what the ledger did since the last pass.
    const poolChain = poolChainOf(config);
    if (poolChain) await syncPoolLoans(db, poolChain);
    const result = await drain(deps);
    const total = Object.values(result).reduce((a, b) => a + b, 0);
    if (total > 0) logger.info("relayer_drained", { ...result });
    const directChain = directChainOf(config);
    if (directChain) {
      await reconcileDirectChain(
        db,
        directChain,
        directBookGateway(clients.public),
        systemClock.nowMs(),
      );
    }
  } catch (error) {
    logger.error("relayer_drain_failed", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
  await reconcilePoolsSafely(db, config.chain, systemClock.nowMs());
}
