/**
 * Lender mandates as matching reads them: what each may still put in, and the
 * rate a request is listed at. Kept apart from `matching.ts`, which moves
 * money, so the loan service can price a request without importing it back.
 */
import {
  type MatchMandate,
  type MatchResult,
  matchRequest,
  type PricedGrade,
  rateCeiling,
} from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress } from "viem";
import type { Db } from "../db/client";
import {
  directContributions,
  type directLoans,
  directMatches,
  lenderMandates,
  relayerJobs,
  users,
} from "../db/schema";
import type { IdrxGateway } from "../integrations/idrx";
import { walletBalance } from "./wallet";

type LoanRow = typeof directLoans.$inferSelect;
export type MandateRow = typeof lenderMandates.$inferSelect;

/** Matches that hold room in a request, or used allocation. */
export const LIVE_MATCH = ["pending", "funding", "funded"] as const;
/** Matches that still wait for their money. */
export const WAITING_MATCH = ["pending", "funding"] as const;

/** How money behind a mandate is read. */
export interface MandateMoney {
  /** SALDO_ONCHAIN: saldo is IDRX in each user's saldo wallet. */
  saldoOnchain: boolean;
  /** Reads saldo wallet balances when the saldo is on chain. */
  idrx?: IdrxGateway | null | undefined;
}

const PRICED: readonly string[] = ["A", "B", "C"];
export const isPricedGrade = (grade: string | null): grade is PricedGrade =>
  grade !== null && PRICED.includes(grade);

/** What each mandate has put in or holds, by mandate id. */
export async function usedByMandate(
  db: Db,
  mandateIds: readonly string[],
): Promise<Map<string, number>> {
  if (mandateIds.length === 0) return new Map();
  const rows = await db
    .select({
      mandateId: directMatches.mandateId,
      used: sql<string>`coalesce(sum(${directMatches.amount}), 0)`,
    })
    .from(directMatches)
    .where(
      and(
        inArray(directMatches.mandateId, [...mandateIds]),
        inArray(directMatches.status, [...LIVE_MATCH]),
      ),
    )
    .groupBy(directMatches.mandateId);
  return new Map(rows.map((row) => [row.mandateId, Number(row.used)]));
}

/** Whether the saldo wallet's permit to custody has been mined. */
async function permitMined(db: Db, jobKey: string | null): Promise<boolean> {
  if (!jobKey) return false;
  const [job] = await db
    .select({ status: relayerJobs.status })
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, jobKey));
  return job?.status === "confirmed";
}

/** The money an auto mandate can move right now, in whole Rupiah. */
async function spendable(
  db: Db,
  money: MandateMoney,
  mandate: MandateRow,
): Promise<number> {
  if (!money.saldoOnchain) return walletBalance(db, mandate.userId);
  // The pull needs the permit on chain, and the IDRX in the saldo wallet.
  if (!(await permitMined(db, mandate.permitJobKey))) return 0;
  if (!money.idrx) return 0;
  const [row] = await db
    .select({ saldoAddress: users.saldoAddress })
    .from(users)
    .where(eq(users.id, mandate.userId));
  if (!row?.saldoAddress) return 0;
  try {
    const units = await money.idrx.balanceOf(getAddress(row.saldoAddress));
    return Number(units / 100n);
  } catch {
    // An unreadable balance matches nothing this time; the next pass retries.
    return 0;
  }
}

/** Every active mandate, with what it may still put in. */
export async function matchMandates(
  db: Db,
  money: MandateMoney,
): Promise<MatchMandate[]> {
  const rows = await db
    .select()
    .from(lenderMandates)
    .where(eq(lenderMandates.active, true));
  const used = await usedByMandate(
    db,
    rows.map((row) => row.id),
  );
  const out: MatchMandate[] = [];
  for (const row of rows) {
    let room = row.allocation - (used.get(row.id) ?? 0);
    // Auto mode moves money without asking: only what is there now counts.
    // Manual mode asks first; the lender tops up if they need to.
    if (room > 0 && row.mode === "auto") {
      room = Math.min(room, await spendable(db, money, row));
    }
    out.push({
      id: row.id,
      lenderUserId: row.userId,
      minAprBps: row.minAprBps,
      grades: row.grades.filter(isPricedGrade),
      maxPerLoan: row.maxPerLoan,
      minTenorDays: row.minTenorDays,
      maxTenorDays: row.maxTenorDays,
      room: Math.max(0, room),
      mode: row.mode === "manual" ? "manual" : "auto",
      createdAtMs: row.createdAt.getTime(),
    });
  }
  return out;
}

/**
 * The highest rate a request may get: the rate it already has, else the
 * borrower's limit within the book's range.
 */
export const limitOf = (loan: Pick<LoanRow, "maxAprBps" | "aprBps">): number =>
  loan.aprBps ?? rateCeiling(loan.maxAprBps);

/**
 * What matching would do for a scored request now: the clearing rate and who
 * would fill it. Read for the borrower's offer, and when they say yes.
 */
export async function previewMatch(
  db: Db,
  money: MandateMoney,
  loan: LoanRow,
  minShare: number,
): Promise<MatchResult | null> {
  if (!isPricedGrade(loan.grade) || loan.principal <= 0) return null;
  return matchRequest(
    {
      borrowerUserId: loan.borrowerUserId,
      grade: loan.grade,
      tenorDays: loan.tenorDays,
      open: loan.principal,
      maxAprBps: limitOf(loan),
      minShare,
    },
    await matchMandates(db, money),
  );
}

/**
 * The rate a cash-flow request is listed at when the borrower says yes: the
 * clearing rate of the mandates that would fill it. Null when none would: the
 * first lender who funds names one, at most the borrower's limit. Lenders who
 * join later get the same rate.
 */
export async function priceAtListing(
  db: Db,
  money: MandateMoney,
  loan: LoanRow,
  minShare: number,
): Promise<number | null> {
  if (loan.aprBps !== null || !isPricedGrade(loan.grade)) return loan.aprBps;
  const result = await previewMatch(db, money, loan, minShare);
  return result?.aprBps ?? null;
}

/**
 * A share arrived: the lender's waiting match on this request is done, at
 * what they actually put in. Call it inside the share's transaction.
 */
export async function settleMatchOnShare(
  tx: Db,
  input: { loanId: string; lenderUserId: string; amount: number; at: Date },
): Promise<void> {
  const [match] = await tx
    .select({ id: directMatches.id, amount: directMatches.amount })
    .from(directMatches)
    .where(
      and(
        eq(directMatches.loanId, input.loanId),
        eq(directMatches.lenderUserId, input.lenderUserId),
        inArray(directMatches.status, [...WAITING_MATCH]),
      ),
    )
    .for("update");
  if (!match) return;
  await tx
    .update(directMatches)
    .set({ status: "funded", amount: input.amount, decidedAt: input.at })
    .where(eq(directMatches.id, match.id));
}

/** Room other lenders' waiting matches hold in a request. */
export async function heldByMatches(
  tx: Db,
  loanId: string,
  exceptUserId: string | null,
): Promise<number> {
  const rows = await tx
    .select({
      lenderUserId: directMatches.lenderUserId,
      amount: directMatches.amount,
    })
    .from(directMatches)
    .where(
      and(
        eq(directMatches.loanId, loanId),
        inArray(directMatches.status, [...WAITING_MATCH]),
      ),
    );
  return rows
    .filter((row) => row.lenderUserId !== exceptUserId)
    .reduce((total, row) => total + row.amount, 0);
}

/** A request closed and gave its money back: its matches no longer use allocation. */
export async function voidMatchesOf(tx: Db, loanId: string): Promise<void> {
  await tx
    .update(directMatches)
    .set({ status: "void" })
    .where(
      and(
        eq(directMatches.loanId, loanId),
        inArray(directMatches.status, [...LIVE_MATCH]),
      ),
    );
}

/** Lenders who already had their turn at a request, whatever they answered. */
export async function lendersSeen(tx: Db, loanId: string): Promise<string[]> {
  const shares = await tx
    .select({ lenderUserId: directContributions.lenderUserId })
    .from(directContributions)
    .where(eq(directContributions.loanId, loanId));
  const matches = await tx
    .select({ lenderUserId: directMatches.lenderUserId })
    .from(directMatches)
    .where(
      and(
        eq(directMatches.loanId, loanId),
        // A void match was the request's fault, not the lender's.
        inArray(directMatches.status, [
          ...LIVE_MATCH,
          "declined",
          "expired",
          "failed",
        ]),
      ),
    );
  return [...new Set([...shares, ...matches].map((row) => row.lenderUserId))];
}
