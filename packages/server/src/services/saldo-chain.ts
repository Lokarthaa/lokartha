/**
 * The saldo on chain: every saldo top-up and every saldo pay-out that did not
 * already move IDRX itself (a payment page, a bank transfer, a QRIS payment)
 * gets its own MockIDRX transaction by custody, so each one has a hash anyone
 * can check. Money in is minted to custody against the transfer's id; money
 * out is burned from custody. The ledger stays the source of truth: these are
 * queued after the fact and can never hold a top-up or a pay-out back.
 */
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { type Address, keccak256, toHex } from "viem";
import type { Db } from "../db/client";
import { relayerJobs, walletTransfers } from "../db/schema";
import { logger } from "../logger";
import { queue, units } from "./direct-chain";
import { IDRX_SOURCE } from "./idrx";
import { SWAP_SOURCE } from "./wallet";

/** The relayer job key of a transfer's proof. */
export const saldoProofKey = (transferId: string): string =>
  `saldo:${transferId}`;

/** The token reference a top-up's mint is made against, one per transfer. */
export const saldoRef = (transferId: string) =>
  keccak256(toHex(saldoProofKey(transferId)));

/** How many transfers one relayer pass queues. */
const BATCH = 25;

/**
 * Queues the proof of every settled saldo transfer that has none yet, oldest
 * first, so a pay-out's burn follows the top-ups that backed it. Answers how
 * many it queued.
 */
export async function queueSaldoProofs(
  db: Db,
  chain: { idrx: Address; custody: Address },
): Promise<number> {
  const due = await db
    .select({
      id: walletTransfers.id,
      kind: walletTransfers.kind,
      amount: walletTransfers.amount,
    })
    .from(walletTransfers)
    .leftJoin(
      relayerJobs,
      eq(
        relayerJobs.idempotencyKey,
        sql`'saldo:' || ${walletTransfers.id}::text`,
      ),
    )
    .where(
      and(
        eq(walletTransfers.status, "succeeded"),
        // IDRX and USDC transfers are chain transactions already.
        or(
          isNull(walletTransfers.bank),
          notInArray(walletTransfers.bank, [IDRX_SOURCE, SWAP_SOURCE]),
        ),
        isNull(relayerJobs.id),
      ),
    )
    .orderBy(asc(walletTransfers.createdAt))
    .limit(BATCH);
  let queued = 0;
  for (const transfer of due) {
    try {
      await queue(db, {
        kind: "saldoProof",
        idempotencyKey: saldoProofKey(transfer.id),
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        ...(transfer.kind === "topup"
          ? {
              functionName: "mintToWallet",
              args: [
                chain.custody,
                units(transfer.amount),
                saldoRef(transfer.id),
              ],
            }
          : { functionName: "redeem", args: [units(transfer.amount)] }),
      });
      queued += 1;
    } catch (error) {
      logger.error("saldo_proof_queue_failed", {
        transferId: transfer.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return queued;
}

/** The proof job of each of these transfers that has one. */
export async function saldoProofs(
  db: Db,
  transferIds: string[],
): Promise<Map<string, { status: string; txHash: string | null }>> {
  const found = new Map<string, { status: string; txHash: string | null }>();
  if (transferIds.length === 0) return found;
  const rows = await db
    .select({
      key: relayerJobs.idempotencyKey,
      status: relayerJobs.status,
      txHash: relayerJobs.txHash,
    })
    .from(relayerJobs)
    .where(inArray(relayerJobs.idempotencyKey, transferIds.map(saldoProofKey)));
  for (const row of rows) {
    found.set(row.key.slice("saldo:".length), {
      status: row.status,
      txHash: row.txHash,
    });
  }
  return found;
}
