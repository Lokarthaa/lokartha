import { koperasiPoolAbi } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import type { Db } from "../db/client";
import { koperasi } from "../db/schema";
import { ApiError } from "../errors";

export interface PoolGateContext {
  db: Db;
  client: PublicClient;
}

/** A koperasi's pool and the governance behind it. */
export interface PoolAddresses {
  pool: Address;
  governance: Address;
}

/** The pool of a koperasi; 409 `POOL_NOT_READY` while it has none. */
export async function poolOf(
  db: Db,
  koperasiId: string,
): Promise<PoolAddresses> {
  const [row] = await db
    .select({
      pool: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(koperasi)
    .where(eq(koperasi.id, koperasiId));
  if (!row?.pool || !row.governance) throw new ApiError(409, "POOL_NOT_READY");
  return { pool: getAddress(row.pool), governance: getAddress(row.governance) };
}

/**
 * Refuses 409 `POOL_PAUSED` while the pool at `pool` is paused, by its own
 * flag or by the global pause. For a caller that already holds the pool's
 * address.
 */
export async function assertNotPaused(
  client: PublicClient,
  pool: Address,
): Promise<void> {
  const paused = await client.readContract({
    address: pool,
    abi: koperasiPoolAbi,
    functionName: "paused",
  });
  if (paused) throw new ApiError(409, "POOL_PAUSED");
}

/**
 * Refuses 409 `POOL_PAUSED` while the koperasi's pool is paused, by its own
 * flag or by the global pause: the pool would revert what the API queues. Call
 * it before anything that starts a submit, a review, an approval, a
 * disbursement, a withdrawal or the execution of a change or a recovery.
 * Payments, QRIS splits and cancellations do not call it.
 * 409 `POOL_NOT_READY` for a koperasi without a pool.
 */
export async function requireNotPaused(
  ctx: PoolGateContext,
  koperasiId: string,
): Promise<void> {
  const { pool } = await poolOf(ctx.db, koperasiId);
  await assertNotPaused(ctx.client, pool);
}
