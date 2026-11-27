import {
  effectiveAnnualRate,
  fromUnits,
  installmentSchedule,
  koperasiPoolAbi,
  loanTotals,
  MAX_BPS,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import type { ApplicationRow } from "../auth/guards";
import { loanIdOf, newSalt, saltedCommitment } from "../chain/ids";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import {
  applications,
  borrowers,
  decisions,
  koperasi,
  koperasiMembers,
  loanTerms,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { enqueue } from "../relayer/jobs";
import { loadDecision } from "./approve-job";
import { audit } from "./audit";
import { commitWithId } from "./commitments";
import { requireAllConsents } from "./consents";

/** The payment clause the borrower agrees to, word for word. */
export const TERMS_CLAUSE =
  "Semua pembayaran wajib lewat potongan QRIS atau VA escrow koperasi.";

export interface ScheduleItem {
  week: number;
  /** UTC calendar date, `YYYY-MM-DD`. */
  dueDate: string;
  /** Rupiah. */
  installment: number;
}

/** What the borrower sees before agreeing (F-13). Amounts are Rupiah. */
export interface Terms {
  principal: number;
  weeklyInstallment: number;
  termWeeks: number;
  totalDue: number;
  totalInterest: number;
  /** Effective annual rate of the installment cashflow, in basis points. */
  effectiveAprBps: number;
  schedule: ScheduleItem[];
  clause: string;
}

export interface TermsContext {
  db: Db;
  clock: Clock;
  client: PublicClient;
}

const isoDate = (unix: number): string =>
  new Date(unix * 1000).toISOString().slice(0, 10);

/** `LoanStatus.Approved` of the pool contract. */
const CHAIN_APPROVED = 3;
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3_600;
/** The pool's `Limits.APPROVAL_TTL`: an approval older than this cannot be disbursed. */
const APPROVAL_TTL_SECONDS = 14 * SECONDS_PER_DAY;
/** Margin kept before the approval runs out, so the job still lands in time. */
const APPROVAL_MARGIN_SECONDS = SECONDS_PER_HOUR;

const termsFor = (
  principalUnits: bigint,
  aprBps: number,
  termWeeks: number,
  startUnix: number,
): Terms => {
  const { installment, totalDue, totalInterest } = loanTotals(
    principalUnits,
    aprBps,
    termWeeks,
  );
  const schedule = installmentSchedule(
    principalUnits,
    aprBps,
    termWeeks,
    startUnix,
  ).map((item) => ({
    week: item.week,
    dueDate: isoDate(item.dueUnix),
    installment: fromUnits(item.installment),
  }));
  return {
    principal: fromUnits(principalUnits),
    weeklyInstallment: fromUnits(installment),
    termWeeks,
    totalDue: fromUnits(totalDue),
    totalInterest: fromUnits(totalInterest),
    effectiveAprBps: effectiveBps(principalUnits, installment, termWeeks),
    schedule,
    clause: TERMS_CLAUSE,
  };
};

const effectiveBps = (
  principalUnits: bigint,
  installment: bigint,
  termWeeks: number,
): number =>
  Math.round(
    effectiveAnnualRate({ principal: principalUnits, installment, termWeeks }) *
      MAX_BPS,
  );

/** The terms the borrower confirmed, as they were shown (the schedule is the stored one). */
function storedTerms(row: typeof loanTerms.$inferSelect): Terms {
  const principalUnits = toUnits(row.principal);
  return {
    principal: row.principal,
    weeklyInstallment: row.weeklyInstallment,
    termWeeks: row.termWeeks,
    totalDue: row.totalDue,
    totalInterest: row.totalDue - row.principal,
    effectiveAprBps: effectiveBps(
      principalUnits,
      toUnits(row.weeklyInstallment),
      row.termWeeks,
    ),
    schedule: row.schedule as ScheduleItem[],
    clause: TERMS_CLAUSE,
  };
}

export interface Quote {
  terms: Terms;
  pool: Address;
  governance: Address;
  /** `approvedAt` of the loan on chain, epoch seconds. */
  approvedAt: number;
}

/**
 * The terms of an approved application, from the loan the pool itself holds
 * (its principal, term and the APR it fixed at approval, which must be the
 * ones of the approved decision): the very arithmetic the pool repeats at
 * disbursement. The weekly due dates count from today, the day the borrower
 * agrees.
 *
 * 409 `INVALID_STATUS` unless the application is `approved`, here and on chain.
 */
export async function quote(
  ctx: TermsContext,
  application: ApplicationRow,
): Promise<Quote> {
  if (application.status !== "approved") {
    throw new ApiError(409, "INVALID_STATUS");
  }
  const [row] = await ctx.db
    .select({
      id: decisions.id,
      pool: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(decisions)
    .innerJoin(applications, eq(applications.id, decisions.applicationId))
    .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
    .where(
      and(
        eq(decisions.applicationId, application.id),
        eq(decisions.kind, "approve"),
        eq(decisions.status, "submitted"),
      ),
    )
    .orderBy(desc(decisions.createdAt))
    .limit(1);
  if (!row) throw new Error("an approved application has no decision");
  if (!row.pool || !row.governance) throw new ApiError(409, "POOL_NOT_READY");
  const decision = await loadDecision(ctx.db, row.id);
  const pool = getAddress(row.pool);
  const loan = await ctx.client.readContract({
    address: pool,
    abi: koperasiPoolAbi,
    functionName: "getLoan",
    args: [loanIdOf(application.applicationRef)],
  });
  if (loan.status !== CHAIN_APPROVED) throw new ApiError(409, "INVALID_STATUS");
  if (
    loan.principal !== toUnits(decision.principal) ||
    loan.termWeeks !== decision.termWeeks
  ) {
    throw new Error("the loan on chain is not the approved decision");
  }
  const startUnix = Math.floor(ctx.clock.nowMs() / 1000);
  return {
    terms: termsFor(loan.principal, loan.aprBps, loan.termWeeks, startUnix),
    pool,
    governance: getAddress(row.governance),
    approvedAt: Number(loan.approvedAt),
  };
}

/**
 * What the borrower sees (F-13). Once they confirmed, it is the confirmed
 * terms, as stored, whatever the loan's status. Before that, the quote for an
 * `approved` application (409 `INVALID_STATUS` otherwise).
 */
export async function termsOf(
  ctx: TermsContext,
  application: ApplicationRow,
): Promise<Terms> {
  const [stored] = await ctx.db
    .select()
    .from(loanTerms)
    .where(eq(loanTerms.applicationId, application.id));
  if (stored) return storedTerms(stored);
  return (await quote(ctx, application)).terms;
}

/**
 * What the pool checks at `disburse`, asked of it now so a refusal is the
 * borrower's (or the admin's) answer and not a reverted job: the pool is not
 * paused (409 `POOL_PAUSED`), the approval is not about to run out (409
 * `APPROVAL_TOO_OLD`), the idle cash covers the principal (409
 * `POOL_CASH_INSUFFICIENT`) and the principal is within the pool's share of
 * its value (409 `LOAN_EXCEEDS_POOL_SHARE`). The chain's own clock decides.
 */
export async function assertCanDisburse(
  client: PublicClient,
  facts: {
    pool: Address;
    governance: Address;
    principal: number;
    approvedAt: number;
  },
): Promise<void> {
  const { pool, governance } = facts;
  const [block, idleCash, paused, poolValue, params] = await Promise.all([
    client.getBlock(),
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "idleCash",
    }),
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "paused",
    }),
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "poolValue",
    }),
    client.readContract({
      address: governance,
      abi: poolGovernanceAbi,
      functionName: "getParams",
    }),
  ]);
  const principalUnits = toUnits(facts.principal);
  if (paused) throw new ApiError(409, "POOL_PAUSED");
  if (
    facts.approvedAt + APPROVAL_TTL_SECONDS - APPROVAL_MARGIN_SECONDS <=
    Number(block.timestamp)
  ) {
    throw new ApiError(409, "APPROVAL_TOO_OLD");
  }
  if (idleCash < principalUnits) {
    throw new ApiError(409, "POOL_CASH_INSUFFICIENT");
  }
  // The pool's own comparison, both sides scaled by MAX_BPS.
  if (
    principalUnits * BigInt(MAX_BPS) >
    poolValue * BigInt(params.maxLoanBps)
  ) {
    throw new ApiError(409, "LOAN_EXCEEDS_POOL_SHARE");
  }
}

/**
 * The borrower is still an active member of the koperasi (404 when not: the
 * membership is what makes the loan theirs to confirm), and holds the row
 * with a shared lock until the transaction ends.
 */
async function requireActiveMembership(
  tx: Db,
  borrowerId: string,
): Promise<void> {
  const rows = await tx
    .select({ id: koperasiMembers.id })
    .from(borrowers)
    .innerJoin(
      koperasiMembers,
      and(
        eq(koperasiMembers.userId, borrowers.userId),
        eq(koperasiMembers.koperasiId, borrowers.koperasiId),
      ),
    )
    .where(
      and(
        eq(borrowers.id, borrowerId),
        eq(koperasiMembers.role, "borrower"),
        eq(koperasiMembers.status, "active"),
      ),
    )
    .for("share", { of: koperasiMembers });
  if (rows.length === 0) throw new NotFound();
}

export interface ConfirmInput {
  application: ApplicationRow;
  userId: string;
  askedForOtherFees: boolean;
}

/**
 * The borrower agrees to the terms. In one transaction: the terms and the
 * answer about other fees are stored, the salted `terms` commitment and the
 * salted commitment of the borrower's disbursement account are made, and the
 * pool's `confirmTerms` is queued. The rest (disbursement, burn and the
 * Rupiah credit) follows from the confirmed jobs.
 *
 * 409 `INVALID_STATUS` unless the application is `approved` and has not
 * confirmed its terms yet; 404 unless the borrower is an active member; 409
 * `CONSENT_REQUIRED` once a consent was revoked; 409 for what the pool would refuse at disbursement
 * (see `assertCanDisburse`).
 */
export async function confirmTerms(
  ctx: TermsContext & { config: Pick<ApiConfig, "columnKey"> },
  input: ConfirmInput,
): Promise<{ jobId: string }> {
  const { application } = input;
  const { terms, pool, governance, approvedAt } = await quote(ctx, application);
  // The pool refuses a disbursement it cannot make: say so now, not after the
  // borrower's agreement is on its way.
  await assertCanDisburse(ctx.client, {
    pool,
    governance,
    principal: terms.principal,
    approvedAt,
  });
  const confirmedAt = new Date(ctx.clock.nowMs());
  return ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`terms:${application.id}`}))`,
    );
    const [current] = await tx
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, application.id));
    const [done] = await tx
      .select({ id: loanTerms.id })
      .from(loanTerms)
      .where(eq(loanTerms.applicationId, application.id));
    if (current?.status !== "approved" || done) {
      throw new ApiError(409, "INVALID_STATUS");
    }
    // Still the borrower's loan to confirm: they are a member, and the consents
    // the score rested on are still given.
    await requireActiveMembership(tx, application.borrowerId);
    await requireAllConsents(tx, application.borrowerId);
    const commitment = await commitWithId(
      tx,
      ctx.config,
      application.id,
      "terms",
      {
        applicationId: application.id,
        principal: terms.principal,
        termWeeks: terms.termWeeks,
        weeklyInstallment: terms.weeklyInstallment,
        totalDue: terms.totalDue,
        askedForOtherFees: input.askedForOtherFees,
      },
    );
    // The reference of the account the money goes to: salted, so the chain
    // learns nothing of the borrower from it.
    const salt = newSalt();
    const offRampRef = saltedCommitment(salt, {
      borrowerId: application.borrowerId,
      kind: "disbursement_account",
    });
    await tx.insert(loanTerms).values({
      applicationId: application.id,
      principal: terms.principal,
      termWeeks: terms.termWeeks,
      weeklyInstallment: terms.weeklyInstallment,
      totalDue: terms.totalDue,
      schedule: terms.schedule,
      askedForOtherFees: input.askedForOtherFees,
      confirmedAt,
      termsCommitmentId: commitment.id,
      offRampRef,
      offRampSaltEnc: encryptJson(ctx.config.columnKey, salt),
    });
    const job = await enqueue(tx, {
      kind: "confirmTerms",
      idempotencyKey: `confirmTerms:${application.id}`,
      sender: "relayer",
      address: pool,
      abi: "koperasiPool",
      functionName: "confirmTerms",
      args: [loanIdOf(application.applicationRef), commitment.commitment],
      applicationId: application.id,
    });
    await audit(tx, {
      actorUserId: input.userId,
      action: "terms.confirmed",
      objectType: "application",
      objectId: application.id,
      meta: { applicationId: application.id, jobId: job.id },
    });
    return { jobId: job.id };
  });
}
