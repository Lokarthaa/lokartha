import type { PublicClient } from "viem";
import type { Db } from "../db/client";
import type { SimClock } from "./sim-clock";

/** Block time is whole seconds, so the two offsets agree only to about this much. */
export const SYNC_TOLERANCE_MS = 2_000;

/** A JSON-RPC call the typed client does not know: the anvil time controls. */
type RawRequest = (args: {
  method: string;
  params: unknown[];
}) => Promise<unknown>;

/** Move a local chain's block time forward by `seconds` and mine a block at the new time. */
export async function increaseChainTime(
  client: PublicClient,
  seconds: number,
): Promise<void> {
  const request = client.request as RawRequest;
  await request({ method: "evm_increaseTime", params: [seconds] });
  await request({ method: "evm_mine", params: [] });
}

/**
 * Bring a local chain and the stored offset to the same simulated time: read
 * the pending block's timestamp as the chain's offset from the base clock, then
 * raise whichever side is behind by more than the tolerance. Safe to repeat.
 * The caller serialises calls.
 */
export async function reconcileSimChain(deps: {
  db: Db;
  clock: SimClock;
  client: PublicClient;
}): Promise<void> {
  const { db, clock, client } = deps;
  await clock.refresh();
  const pending = await client.getBlock({ blockTag: "pending" });
  const chainOffsetMs = Number(pending.timestamp) * 1000 - clock.baseNowMs();
  const dbOffsetMs = clock.offsetMs();
  if (dbOffsetMs < chainOffsetMs - SYNC_TOLERANCE_MS) {
    await db.transaction((tx) => clock.raiseTo(tx, chainOffsetMs));
    await clock.refresh();
  } else if (chainOffsetMs < dbOffsetMs - SYNC_TOLERANCE_MS) {
    await increaseChainTime(
      client,
      Math.ceil((dbOffsetMs - chainOffsetMs) / 1000),
    );
  }
}
