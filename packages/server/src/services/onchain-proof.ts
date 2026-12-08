/**
 * Every on-chain transaction behind a user's money, with its hash, so the app
 * can link each one to the explorer: shares they put into a book (from their
 * wallet, or by custody for a saldo share), what their wallet took back out,
 * the steps of their own loans, and IDRX or USDC moved to or from the saldo.
 */
import { and, desc, eq, inArray, isNull, like, or } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  directBookEntries,
  directContributions,
  directLoans,
  relayerJobs,
  walletTransfers,
} from "../db/schema";
import { IDRX_SOURCE } from "./idrx";
import { saldoProofs } from "./saldo-chain";
import { chainHash, SWAP_SOURCE } from "./wallet";

export type OnchainKind =
  | "fund"
  | "claim"
  | "refund"
  | "create"
  | "repay"
  | "deposit"
  | "withdraw"
  | "swap"
  /** A saldo top-up, minted to custody against it. */
  | "topup"
  /** Saldo paid out (bank, supplier, QRIS), burned from custody. */
  | "payout";

export interface OnchainTransaction {
  id: string;
  kind: OnchainKind;
  /** Whole Rupiah, or null when the step moves no money (opening a request). */
  amount: number | null;
  loanId: string | null;
  businessName: string | null;
  /** "pending" until the chain confirms it; a failed one never moved money. */
  status: "confirmed" | "pending" | "failed";
  /** Null while it waits for its turn to be sent. */
  txHash: string | null;
  createdAt: string;
}

const LIMIT = 100;

const jobStatus = (status: string): OnchainTransaction["status"] =>
  status === "confirmed"
    ? "confirmed"
    : status === "failed" || status === "needs_reconcile"
      ? "failed"
      : "pending";

/** MockIDRX has 2 decimals; a step's amount is its second argument. */
function rupiahOf(args: unknown): number | null {
  if (!Array.isArray(args) || args.length < 2) return null;
  try {
    return Number(BigInt(String(args[1])) / 100n);
  } catch {
    return null;
  }
}

export async function onchainTransactions(
  db: Db,
  userId: string,
): Promise<OnchainTransaction[]> {
  const rows: OnchainTransaction[] = [];

  // Shares this user put in: their own hash, or custody's job for a saldo share.
  const shares = await db
    .select({
      id: directContributions.id,
      amount: directContributions.amount,
      loanId: directContributions.loanId,
      businessName: directLoans.businessName,
      txHash: directContributions.txHash,
      jobHash: relayerJobs.txHash,
      jobStatus: relayerJobs.status,
      createdAt: directContributions.createdAt,
    })
    .from(directContributions)
    .innerJoin(directLoans, eq(directLoans.id, directContributions.loanId))
    .leftJoin(
      relayerJobs,
      eq(relayerJobs.idempotencyKey, directContributions.chainJobKey),
    )
    .where(
      and(
        eq(directContributions.lenderUserId, userId),
        isNull(directContributions.reversedAt),
      ),
    )
    .orderBy(desc(directContributions.createdAt))
    .limit(LIMIT);
  for (const share of shares) {
    const own = chainHash(share.txHash);
    // A saldo share on a loan that is not mirrored has no transaction at all.
    if (!own && share.jobStatus === null) continue;
    rows.push({
      id: share.id,
      kind: "fund",
      amount: share.amount,
      loanId: share.loanId,
      businessName: share.businessName,
      status: own ? "confirmed" : jobStatus(share.jobStatus ?? ""),
      txHash: own ?? chainHash(share.jobHash),
      createdAt: share.createdAt.toISOString(),
    });
  }

  // What their wallet took out of a book.
  const taken = await db
    .select({
      id: directBookEntries.id,
      kind: directBookEntries.kind,
      amount: directBookEntries.amount,
      loanId: directBookEntries.loanId,
      businessName: directLoans.businessName,
      txHash: directBookEntries.txHash,
      createdAt: directBookEntries.createdAt,
    })
    .from(directBookEntries)
    .innerJoin(directLoans, eq(directLoans.id, directBookEntries.loanId))
    .where(
      and(
        eq(directBookEntries.lenderUserId, userId),
        inArray(directBookEntries.kind, ["claimed", "refunded"]),
      ),
    )
    .orderBy(desc(directBookEntries.createdAt))
    .limit(LIMIT);
  for (const entry of taken) {
    const txHash = chainHash(entry.txHash);
    if (!txHash) continue;
    rows.push({
      id: entry.id,
      kind: entry.kind === "claimed" ? "claim" : "refund",
      amount: entry.amount,
      loanId: entry.loanId,
      businessName: entry.businessName,
      status: "confirmed",
      txHash,
      createdAt: entry.createdAt.toISOString(),
    });
  }

  // Their own loans: the request opened on chain, and each repayment.
  const loans = await db
    .select({ id: directLoans.id, businessName: directLoans.businessName })
    .from(directLoans)
    .where(eq(directLoans.borrowerUserId, userId));
  if (loans.length > 0) {
    const names = new Map(loans.map((loan) => [loan.id, loan.businessName]));
    const steps = await db
      .select({
        id: relayerJobs.id,
        key: relayerJobs.idempotencyKey,
        args: relayerJobs.args,
        status: relayerJobs.status,
        txHash: relayerJobs.txHash,
        createdAt: relayerJobs.createdAt,
      })
      .from(relayerJobs)
      .where(
        or(
          ...loans.flatMap((loan) => [
            eq(relayerJobs.idempotencyKey, `direct:${loan.id}:create`),
            like(relayerJobs.idempotencyKey, `direct:${loan.id}:repay:%`),
          ]),
        ),
      )
      .orderBy(desc(relayerJobs.createdAt))
      .limit(LIMIT);
    for (const step of steps) {
      const [, loanId = "", name = ""] = step.key.split(":");
      const create = name === "create";
      rows.push({
        id: step.id,
        kind: create ? "create" : "repay",
        amount: create ? null : rupiahOf(step.args),
        loanId,
        businessName: names.get(loanId) ?? null,
        status: jobStatus(step.status),
        txHash: chainHash(step.txHash),
        createdAt: step.createdAt.toISOString(),
      });
    }
  }

  // Every saldo transfer: IDRX or USDC moved with their wallet carries its
  // own hash; the rest have custody's mint or burn (services/saldo-chain.ts).
  const transfers = await db
    .select()
    .from(walletTransfers)
    .where(
      and(
        eq(walletTransfers.userId, userId),
        eq(walletTransfers.status, "succeeded"),
      ),
    )
    .orderBy(desc(walletTransfers.createdAt))
    .limit(LIMIT);
  const proofs = await saldoProofs(
    db,
    transfers.filter((row) => !chainHash(row.providerId)).map((row) => row.id),
  );
  for (const row of transfers) {
    const own = chainHash(row.providerId);
    const proof = own ? null : proofs.get(row.id);
    if (!own && !proof) continue;
    const onWallet = row.bank === IDRX_SOURCE || row.bank === SWAP_SOURCE;
    rows.push({
      id: row.id,
      kind:
        row.bank === SWAP_SOURCE
          ? "swap"
          : onWallet
            ? row.kind === "topup"
              ? "deposit"
              : "withdraw"
            : row.kind === "topup"
              ? "topup"
              : "payout",
      amount: row.amount,
      loanId: null,
      businessName: null,
      status: own ? "confirmed" : jobStatus(proof?.status ?? ""),
      txHash: own ?? chainHash(proof?.txHash),
      createdAt: row.createdAt.toISOString(),
    });
  }

  return rows
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, LIMIT);
}
