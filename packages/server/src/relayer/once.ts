import { privateKeyToAccount } from "viem/accounts";
import { chainClients } from "../chain/clients";
import { systemClock } from "../clock";
import { chainIdrx } from "../integrations/idrx";
import { logger } from "../logger";
import { runtime } from "../runtime";
import {
  directBookGateway,
  directChainOf,
  reconcileDirectChain,
} from "../services/direct-chain";
import { sweepMatches } from "../services/matching";
import { poolChainOf, syncPoolLoans } from "../services/pool-chain";
import { queueSaldoProofs } from "../services/saldo-chain";
import { queueCutoverMints } from "../services/saldo-cutover";
import { queueLedgerForwards } from "../services/saldo-forward";
import { advanceSaldoPayouts } from "../services/saldo-onchain";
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
  const deps = await relayerDeps(budgetMs);
  try {
    // POOL_ONCHAIN: queue what the ledger did since the last pass.
    const poolChain = poolChainOf(config);
    if (poolChain) await syncPoolLoans(db, poolChain);
    const directChain = directChainOf(config);
    // DIRECT_ONCHAIN: each settled saldo transfer gets custody's mint or burn
    // (with SALDO_ONCHAIN, its mint to the user's saldo wallet).
    if (directChain) {
      await queueSaldoProofs(db, directChain, {
        saldoOnchain: config.saldoOnchain,
        since: config.saldoOnchainSince,
      });
      // SALDO_ONCHAIN: ledger credits since the cutover go to saldo wallets.
      if (config.saldoOnchain && config.saldoOnchainSince) {
        // The cutover mint first, so an account's old saldo lands before
        // anything credited after it.
        await queueCutoverMints(
          db,
          directChain,
          config.saldoOnchainSince,
          systemClock.nowMs(),
        );
        await queueLedgerForwards(db, directChain, config.saldoOnchainSince);
      }
    }
    const result = await drain(deps);
    // SALDO_ONCHAIN: burns that were just mined become payouts.
    if (config.saldoOnchain) {
      await advanceSaldoPayouts(db, {
        config,
        token: config.chain.deployments.mockIdrx,
        nowMs: systemClock.nowMs(),
      });
    }
    // Manual matches past their time, and pulls the chain refused, free
    // their room for the next mandates; new money may fit waiting requests.
    await sweepMatches(
      db,
      {
        saldoOnchain: config.saldoOnchain === true,
        idrx: directChain ? chainIdrx(config.chain) : null,
        chain: directChain,
        nowMs: systemClock.nowMs(),
      },
      { all: true },
    );
    const total = Object.values(result).reduce((a, b) => a + b, 0);
    if (total > 0) logger.info("relayer_drained", { ...result });
    if (directChain) {
      await reconcileDirectChain(
        db,
        directChain,
        directBookGateway(deps.clients.public),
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

/** What a drain needs, built from the process-wide runtime. */
async function relayerDeps(budgetMs: number): Promise<RelayerDeps> {
  const { config, db } = await runtime();
  const clients = chainClients(config.chain);
  const handlers = createHandlerRegistry();
  registerJobHandlers(
    handlers,
    config.chain.deployments,
    privateKeyToAccount(config.chain.keys.bridge).address,
  );
  return {
    db,
    clients,
    clock: systemClock,
    handlers,
    signal: AbortSignal.timeout(budgetMs),
  };
}

/**
 * Only sends what is queued: no mirror or pool checks, so it is cheap enough
 * to run while a page waits on a relayed transaction. A drain already running
 * makes it a no-op.
 */
export async function drainOnce(budgetMs: number): Promise<void> {
  try {
    const result = await drain(await relayerDeps(budgetMs));
    const total = Object.values(result).reduce((a, b) => a + b, 0);
    if (total > 0) logger.info("relayer_drained", { ...result });
  } catch (error) {
    logger.error("relayer_drain_failed", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
}
