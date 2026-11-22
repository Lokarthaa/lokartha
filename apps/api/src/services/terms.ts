import {
  effectiveAnnualRate,
  fromUnits,
  installmentSchedule,
  loanTotals,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { getAddress, type PublicClient } from "viem";
import type { ApplicationRow } from "../auth/guards";
import { loanIdOf, newSalt, saltedCommitment } from "../chain/ids";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import { applications, decisions, koperasi, loanTerms } from "../db/schema";
import { ApiError } from "../errors";
import { enqueue } from "../relayer/jobs";
import { loadDecision } from "./approve-job";
import { audit } from "./audit";
import { commitWithId } from "./commitments";

/** The payment clause the borrower agrees to, word for word. */
export const TERMS_CLAUSE =
  "Semua pembayaran wajib lewat potongan QRIS atau VA escrow koperasi.";

const BPS = 10_000;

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

/**
 * The terms of an approved application, from the approved decision's
 * principal and term and the APR the pool's own parameters give its grade: the
 * same arithmetic the pool does at disbursement. The weekly due dates count
 * from today, the day the borrower agrees.
 *
 * 409 `INVALID_STATUS` unless the application is `approved`.
 */
export async function termsOf(
  ctx: TermsContext,
  application: ApplicationRow,
): Promise<Terms> {
  if (application.status !== "approved") {
    throw new ApiError(409, "INVALID_STATUS");
  }
  const [row] = await ctx.db
    .select({ id: decisions.id, governance: koperasi.governanceAddress })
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
  if (!row?.governance)
    throw new Error("an approved application has no decision");
  const decision = await loadDecision(ctx.db, row.id);
  const params = await ctx.client.readContract({
    address: getAddress(row.governance),
    abi: poolGovernanceAbi,
    functionName: "getParams",
  });
  const aprBps = params.aprBps[decision.score.grade];
  if (aprBps === undefined) throw new Error("the approved grade has no APR");

  const principalUnits = toUnits(decision.principal);
  const { installment, totalDue, totalInterest } = loanTotals(
    principalUnits,
    aprBps,
    decision.termWeeks,
  );
  const startUnix = Math.floor(ctx.clock.nowMs() / 1000);
  const schedule = installmentSchedule(
    principalUnits,
    aprBps,
    decision.termWeeks,
    startUnix,
  ).map((item) => ({
    week: item.week,
    dueDate: isoDate(item.dueUnix),
    installment: fromUnits(item.installment),
  }));
  return {
    principal: decision.principal,
    weeklyInstallment: fromUnits(installment),
    termWeeks: decision.termWeeks,
    totalDue: fromUnits(totalDue),
    totalInterest: fromUnits(totalInterest),
    effectiveAprBps: Math.round(
      effectiveAnnualRate({
        principal: principalUnits,
        installment,
        termWeeks: decision.termWeeks,
      }) * BPS,
    ),
    schedule,
    clause: TERMS_CLAUSE,
  };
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
 * confirmed its terms yet.
 */
export async function confirmTerms(
  ctx: TermsContext & { config: Pick<ApiConfig, "columnKey"> },
  input: ConfirmInput,
): Promise<{ jobId: string }> {
  const { application } = input;
  const terms = await termsOf(ctx, application);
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
    const [target] = await tx
      .select({ pool: koperasi.poolAddress })
      .from(koperasi)
      .where(eq(koperasi.id, application.koperasiId));
    if (!target?.pool) throw new ApiError(409, "POOL_NOT_READY");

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
      address: getAddress(target.pool),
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
