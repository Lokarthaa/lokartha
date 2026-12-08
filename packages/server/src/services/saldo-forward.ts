/**
 * SALDO_ONCHAIN: money the ledger still credits after the cutover is sent on
 * chain from custody to the user's saldo wallet, one transfer per entry, so
 * no Rupiah lives only in the database. That is a lender's return or refund
 * on a share custody held, the lenders' part of a late fee, a payout Xendit
 * gave back from before the cutover, a top-up asked for before the cutover
 * and paid after it, and the principal of a loan whose book borrower is
 * custody. What already moved on chain is left out: top-ups
 * (services/saldo-chain.ts), signed pay-outs given back (their redemption is
 * reversed) and principal the book paid to the borrower's own saldo wallet.
 */
import {
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Address, getAddress } from "viem";
import type { Db } from "../db/client";
import {
  relayerJobs,
  users,
  walletEntries,
  walletTransfers,
} from "../db/schema";
import { logger } from "../logger";
import { queue, units } from "./direct-chain";
import { SIGNED_PREFIX } from "./saldo-onchain";

/** The relayer job key of an entry's transfer. */
export const forwardKey = (entryId: string): string => `saldo-entry:${entryId}`;

const FORWARDED = [
  "return",
  "refund",
  "reversal",
  "disburse",
  "topup",
] as const;
const BATCH = 25;

/** Queues custody's transfer for each credit since the cutover that has none. */
export async function queueLedgerForwards(
  db: Db,
  chain: { idrx: Address; custody: Address },
  since: Date,
): Promise<number> {
  const forwarded = alias(relayerJobs, "forwarded");
  const created = alias(relayerJobs, "created");
  const due = await db
    .select({
      id: walletEntries.id,
      amount: walletEntries.amount,
      saldoAddress: users.saldoAddress,
    })
    .from(walletEntries)
    .innerJoin(users, eq(users.id, walletEntries.userId))
    .leftJoin(
      forwarded,
      eq(
        forwarded.idempotencyKey,
        sql`'saldo-entry:' || ${walletEntries.id}::text`,
      ),
    )
    .leftJoin(walletTransfers, eq(walletTransfers.id, walletEntries.transferId))
    .leftJoin(
      created,
      eq(
        created.idempotencyKey,
        sql`'direct:' || ${walletEntries.loanId}::text || ':create'`,
      ),
    )
    .where(
      and(
        gte(walletEntries.createdAt, since),
        gt(walletEntries.amount, 0),
        inArray(walletEntries.kind, [...FORWARDED]),
        isNotNull(users.saldoAddress),
        isNull(forwarded.id),
        // A signed pay-out given back: its redemption is reversed on chain.
        or(
          sql`${walletEntries.kind} <> 'reversal'`,
          isNull(walletTransfers.id),
          sql`${walletTransfers.referenceId} not like ${`${SIGNED_PREFIX}%`}`,
        ),
        // A top-up asked for before the cutover and paid after it: its mint
        // went to custody. Later ones were minted to the saldo wallet, and a
        // top-up made to pay a loan pays through custody.
        or(
          sql`${walletEntries.kind} <> 'topup'`,
          and(
            sql`${walletTransfers.createdAt} < ${since.toISOString()}::timestamptz`,
            sql`${walletTransfers.referenceId} not like 'wt-repay-%'`,
          ),
        ),
        // Principal the book sent to the borrower's own wallet already.
        or(
          sql`${walletEntries.kind} <> 'disburse'`,
          isNull(created.id),
          sql`lower(${created.args} ->> 1) = ${chain.custody.toLowerCase()}`,
        ),
      ),
    )
    .orderBy(asc(walletEntries.createdAt))
    .limit(BATCH);
  let queued = 0;
  for (const entry of due) {
    try {
      await queue(db, {
        kind: "saldoProof",
        idempotencyKey: forwardKey(entry.id),
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        functionName: "transfer",
        args: [getAddress(entry.saldoAddress as string), units(entry.amount)],
      });
      queued += 1;
    } catch (error) {
      logger.error("saldo_forward_queue_failed", {
        entryId: entry.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return queued;
}
