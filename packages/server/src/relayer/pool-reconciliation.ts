import type { ChainConfig } from "../chain/config";
import { rpcPoolReader } from "../chain/pool-reader";
import type { Db } from "../db/client";
import { logger } from "../logger";
import { reconcilePoolsIfDue } from "../services/pool-reconciliation";

/**
 * The relayer's turn at the pool check: runs it when due and never throws, so
 * it cannot get in the way of the transaction queue.
 */
export async function reconcilePoolsSafely(
  db: Db,
  chain: ChainConfig,
  nowMs: number,
): Promise<void> {
  try {
    const result = await reconcilePoolsIfDue(db, rpcPoolReader(chain), nowMs);
    if (result) logger.info("pools_reconciled", { ...result });
  } catch (error) {
    logger.error("pool_reconcile_failed", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
}
