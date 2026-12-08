/**
 * The saldo on chain: every saldo top-up and every saldo pay-out that did not
 * already move IDRX itself (a payment page, a bank transfer, a QRIS payment)
 * gets its own MockIDRX transaction by custody, so each one has a hash anyone
 * can check. Money in is minted to custody against the transfer's id; money
 * out is burned from custody. With SALDO_ONCHAIN on, money in goes to the
 * user's saldo wallet instead (services/saldo-onchain.ts moves money out). The ledger stays the source of truth: these are
 * queued after the fact and can never hold a top-up or a pay-out back.
 */
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notLike,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type Address, keccak256, toHex } from "viem";
import type { Db } from "../db/client";
import { relayerJobs, users, walletTransfers } from "../db/schema";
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
  options: {
    saldoOnchain?: boolean | undefined;
    /** SALDO_ONCHAIN_SINCE: top-ups from then on go to the saldo wallet. */
    since?: Date | null | undefined;
  } = {},
): Promise<number> {
  const since = options.saldoOnchain === true ? (options.since ?? null) : null;
  // SALDO_ONCHAIN: a top-up since the cutover is the user's money in their
  // saldo wallet; one made to pay a loan (`wt-repay-`) pays through custody.
  const toWallet: SQL = since
    ? (and(
        eq(walletTransfers.kind, "topup"),
        gte(walletTransfers.createdAt, since),
        notLike(walletTransfers.referenceId, "wt-repay-%"),
      ) as SQL)
    : sql`false`;
  const due = await db
    .select({
      id: walletTransfers.id,
      kind: walletTransfers.kind,
      amount: walletTransfers.amount,
      bank: walletTransfers.bank,
      saldoAddress: users.saldoAddress,
      toWallet: sql<boolean>`coalesce(${toWallet}, false)`,
    })
    .from(walletTransfers)
    .innerJoin(users, eq(users.id, walletTransfers.userId))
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
        isNull(relayerJobs.id),
        // IDRX transfers are chain transactions already. A signed pay-out
        // (`wr-`) carries its own job.
        or(isNull(walletTransfers.bank), ne(walletTransfers.bank, IDRX_SOURCE)),
        or(
          // Custody's own proof. A USDC swap needs none: its IDRX is minted
          // to custody by the swap itself.
          and(
            not(toWallet),
            or(
              isNull(walletTransfers.bank),
              ne(walletTransfers.bank, SWAP_SOURCE),
            ),
          ),
          // To the saldo wallet, once the account has one.
          and(toWallet, isNotNull(users.saldoAddress)),
        ),
      ),
    )
    .orderBy(asc(walletTransfers.createdAt))
    .limit(BATCH);
  let queued = 0;
  for (const transfer of due) {
    try {
      const wallet = transfer.toWallet ? transfer.saldoAddress : null;
      await queue(db, {
        kind: "saldoProof",
        idempotencyKey: saldoProofKey(transfer.id),
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        ...(wallet
          ? transfer.bank === SWAP_SOURCE
            ? // The swap minted to custody: passed on to the saldo wallet.
              {
                functionName: "transfer",
                args: [wallet, units(transfer.amount)],
              }
            : {
                functionName: "mintToWallet",
                args: [wallet, units(transfer.amount), saldoRef(transfer.id)],
              }
          : transfer.kind === "topup"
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

/**
 * SALDO_ONCHAIN: whether a top-up of this user is paid but its mint to the
 * saldo wallet is not confirmed yet. The wallet page asks the host to run the
 * relayer then (next.ts), so the money does not wait for the next schedule.
 */
export async function saldoTopupsInFlight(
  db: Db,
  userId: string,
  since: Date,
): Promise<boolean> {
  const [row] = await db
    .select({ id: walletTransfers.id })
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
        eq(walletTransfers.userId, userId),
        eq(walletTransfers.kind, "topup"),
        eq(walletTransfers.status, "succeeded"),
        gte(walletTransfers.createdAt, since),
        or(isNull(relayerJobs.id), ne(relayerJobs.status, "confirmed")),
      ),
    )
    .limit(1);
  return row !== undefined;
}
