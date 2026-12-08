/**
 * The SALDO_ONCHAIN cutover: each account's saldo as the ledger had it at
 * SALDO_ONCHAIN_SINCE is minted once into its saldo wallet. Everything the
 * ledger credits from then on reaches the wallet on its own (top-ups in
 * services/saldo-chain.ts, the rest in services/saldo-forward.ts), so the
 * two never count the same Rupiah. An account that binds its saldo wallet
 * later gets its mint then.
 */
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { type Address, getAddress, keccak256, toHex } from "viem";
import type { Db } from "../db/client";
import { relayerJobs, users, walletEntries } from "../db/schema";
import { logger } from "../logger";
import { queue, units } from "./direct-chain";

/** The relayer job key of an account's cutover mint. */
export const cutoverKey = (userId: string): string => `saldo-cutover:${userId}`;

const BATCH = 25;

/** Each account's saldo at `since` that has no cutover mint yet, above zero. */
export async function cutoverBalances(
  db: Db,
  since: Date,
  limit = BATCH,
): Promise<Array<{ userId: string; saldoAddress: string; amount: number }>> {
  const amount = sql<string>`sum(${walletEntries.amount})`;
  const rows = await db
    .select({
      userId: users.id,
      saldoAddress: users.saldoAddress,
      amount,
    })
    .from(walletEntries)
    .innerJoin(users, eq(users.id, walletEntries.userId))
    .leftJoin(
      relayerJobs,
      eq(
        relayerJobs.idempotencyKey,
        sql`'saldo-cutover:' || ${users.id}::text`,
      ),
    )
    .where(
      and(
        lt(walletEntries.createdAt, since),
        isNotNull(users.saldoAddress),
        isNull(relayerJobs.id),
      ),
    )
    .groupBy(users.id, users.saldoAddress)
    .having(sql`${amount} > 0`)
    .orderBy(users.id)
    .limit(limit);
  return rows.map((row) => ({
    userId: row.userId,
    saldoAddress: row.saldoAddress as string,
    amount: Number(row.amount),
  }));
}

/** Queues the cutover mint of each account that is due one, once `since` has passed. */
export async function queueCutoverMints(
  db: Db,
  chain: { idrx: Address },
  since: Date,
  nowMs: number,
): Promise<number> {
  if (nowMs < since.getTime()) return 0;
  let queued = 0;
  for (const due of await cutoverBalances(db, since)) {
    try {
      await queue(db, {
        kind: "saldoProof",
        idempotencyKey: cutoverKey(due.userId),
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        functionName: "mintToWallet",
        args: [
          getAddress(due.saldoAddress),
          units(due.amount),
          keccak256(toHex(cutoverKey(due.userId))),
        ],
      });
      queued += 1;
    } catch (error) {
      logger.error("saldo_cutover_queue_failed", {
        userId: due.userId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return queued;
}
