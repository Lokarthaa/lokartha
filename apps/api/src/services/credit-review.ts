import {
  type CategorizedTx,
  canonicalJson,
  fromUnits,
  type Grade,
  type IcsResult,
  IcsResultSchema,
  type IdebFacility,
  IdebReport,
  toUnits,
  weeklyInstallmentUnits,
} from "@lokartha/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { ApplicationRow } from "../auth/guards";
import { decryptJson, sha256Hex } from "../crypto";
import type { Db } from "../db/client";
import {
  creditObservations,
  creditReviews,
  creditScores,
  idebReports,
  koperasi,
} from "../db/schema";
import { ApiError } from "../errors";
import { audit } from "./audit";
import { requireAllConsents } from "./consents";

/** Flags that need a written override reason before a review can be signed. */
const OVERRIDE_FLAGS = [
  "COLLECTIBILITY_3_PLUS_ACTIVE",
  "DSR_ABOVE_LIMIT",
  "NO_IDEB",
  "UNVERIFIED_IDEB",
] as const;

export type CreditFlag = (typeof OVERRIDE_FLAGS)[number] | "GRADE_D";

/** The iDeb reports listed in a review, newest first. */
export const MAX_IDEB_REPORTS = 20;
const COLLECTIBILITY_WATCH = 3;
const MAX_BPS = 10_000;
/** Observed loan debits cover a 91-day window; a month is taken as 30 days. */
const WINDOW_DAYS = 91n;
const MONTH_DAYS = 30n;
const WEEKS_PER_YEAR = 52n;
const MONTHS_PER_YEAR = 12n;

export interface DsrInput {
  facilities: readonly IdebFacility[];
  /** Sum of loan debits seen in the bank statement over the 91-day window, in Rupiah. */
  loanDebitsInWindow: number;
  /** Weekly installment of the requested loan, in Rupiah. */
  newWeeklyInstallment: number;
  /** Lower band of monthly income, in Rupiah. */
  monthlyIncomeLower: number;
  limitBps: number;
}

export interface MonthlyInstallments {
  existingMonthly: number;
  newMonthly: number;
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

const isActive = (facility: IdebFacility): boolean => facility.outstanding > 0;

/**
 * Monthly installments in whole Rupiah, rounded up. Existing is the larger of
 * the iDeb estimate (`outstanding / 12` of each active facility, because the
 * bureau report carries no installment) and the loan debits observed in the
 * bank statement, spread from 91 days to a 30-day month.
 */
export function monthlyInstallments(input: DsrInput): MonthlyInstallments {
  const outstanding = input.facilities
    .filter(isActive)
    .reduce((sum, f) => sum + BigInt(f.outstanding), 0n);
  const fromFacilities = ceilDiv(outstanding, MONTHS_PER_YEAR);
  const fromDebits = ceilDiv(
    BigInt(input.loanDebitsInWindow) * MONTH_DAYS,
    WINDOW_DAYS,
  );
  const newMonthly = ceilDiv(
    BigInt(input.newWeeklyInstallment) * WEEKS_PER_YEAR,
    MONTHS_PER_YEAR,
  );
  return {
    existingMonthly: Math.max(Number(fromFacilities), Number(fromDebits)),
    newMonthly: Number(newMonthly),
  };
}

/**
 * Debt service ratio in basis points, rounded up, and the flags it raises.
 * Zero income gives 10000 bps and `DSR_ABOVE_LIMIT`.
 */
export function computeDsr(input: DsrInput): {
  dsrBps: number;
  flags: CreditFlag[];
} {
  const flags: CreditFlag[] = [];
  if (
    input.facilities.some(
      (f) => isActive(f) && f.collectibility >= COLLECTIBILITY_WATCH,
    )
  ) {
    flags.push("COLLECTIBILITY_3_PLUS_ACTIVE");
  }

  let dsrBps = MAX_BPS;
  if (input.monthlyIncomeLower > 0) {
    const { existingMonthly, newMonthly } = monthlyInstallments(input);
    dsrBps = Number(
      ceilDiv(
        BigInt(MAX_BPS) * BigInt(existingMonthly + newMonthly),
        BigInt(input.monthlyIncomeLower),
      ),
    );
  }
  if (input.monthlyIncomeLower <= 0 || dsrBps > input.limitBps) {
    flags.push("DSR_ABOVE_LIMIT");
  }
  return { dsrBps, flags };
}

/** Weekly installment in Rupiah for the loan the application asks for; 0 for grade D. */
function newWeeklyInstallment(
  application: Pick<ApplicationRow, "amount" | "tenorWeeks">,
  score: IcsResult,
): number {
  if (score.grade === "D") return 0;
  const grade: Exclude<Grade, "D"> = score.grade;
  return fromUnits(
    weeklyInstallmentUnits(
      toUnits(application.amount),
      score.aprBpsByGrade[grade],
      application.tenorWeeks,
    ),
  );
}

export interface IdebView {
  verified: boolean;
  source: "proof" | "upload";
  createdAt: string;
  facilities: IdebFacility[];
}

/** A loan transaction as the officer sees it: no balance and no classifier output. */
export interface ObservationView {
  date: string;
  direction: "in" | "out";
  amount: number;
  counterpartyName: string;
  description: string;
}

export interface CreditReviewView {
  ideb: IdebView[];
  observations: ObservationView[];
  dsr: {
    dsrBps: number;
    limitBps: number;
    existingMonthly: number;
    newMonthly: number;
    incomeMonthly: number;
  };
  flags: CreditFlag[];
}

/**
 * Everything an officer reads for one application. The caller holds the
 * transaction in which the borrower's two consents were checked. Throws 409
 * `SCORE_REQUIRED` before the application is scored.
 */
export async function loadCreditReview(
  tx: Db,
  columnKey: Uint8Array,
  application: ApplicationRow,
): Promise<CreditReviewView> {
  const [scoreRow] = await tx
    .select({ result: creditScores.result })
    .from(creditScores)
    .where(
      and(
        eq(creditScores.applicationId, application.id),
        isNull(creditScores.supersededAt),
      ),
    );
  if (!scoreRow) throw new ApiError(409, "SCORE_REQUIRED");
  const score = IcsResultSchema.parse(scoreRow.result);

  const [koperasiRow] = await tx
    .select({ dsrLimitBps: koperasi.dsrLimitBps })
    .from(koperasi)
    .where(eq(koperasi.id, application.koperasiId));
  if (!koperasiRow) throw new Error("koperasi of the application is missing");

  const newestFirst = desc(idebReports.createdAt);
  const reportRows = await tx
    .select()
    .from(idebReports)
    .where(eq(idebReports.applicationId, application.id))
    .orderBy(newestFirst)
    .limit(MAX_IDEB_REPORTS);
  if (
    reportRows.length === MAX_IDEB_REPORTS &&
    !reportRows.some((r) => r.verified)
  ) {
    // A pile of newer uploads must not hide the verified report: it takes the
    // place of the oldest listed one.
    const [verifiedRow] = await tx
      .select()
      .from(idebReports)
      .where(
        and(
          eq(idebReports.applicationId, application.id),
          eq(idebReports.verified, true),
        ),
      )
      .orderBy(newestFirst)
      .limit(1);
    if (verifiedRow) reportRows.splice(-1, 1, verifiedRow);
  }
  const ideb: IdebView[] = reportRows.map((row) => ({
    verified: row.verified,
    source: row.sourceProofId === null ? "upload" : "proof",
    createdAt: row.createdAt.toISOString(),
    facilities: IdebReport.parse(decryptJson(columnKey, row.reportEnc))
      .facilities,
  }));

  const [observationRow] = await tx
    .select({ enc: creditObservations.observationsEnc })
    .from(creditObservations)
    .where(eq(creditObservations.applicationId, application.id));
  const observations: ObservationView[] = (
    observationRow
      ? decryptJson<CategorizedTx[]>(columnKey, observationRow.enc)
      : []
  ).map(({ date, direction, amount, counterpartyName, description }) => ({
    date,
    direction,
    amount,
    counterpartyName,
    description,
  }));

  // The newest verified report wins; else the newest upload, flagged.
  const verified = ideb.find((report) => report.verified);
  const selected = verified ?? ideb[0];
  const flags: CreditFlag[] = [];
  const facilities = selected?.facilities ?? [];

  const incomeMonthly = score.confidenceBand.lower;
  const input: DsrInput = {
    facilities,
    loanDebitsInWindow: observations
      .filter((tx) => tx.direction === "out")
      .reduce((sum, tx) => sum + tx.amount, 0),
    newWeeklyInstallment: newWeeklyInstallment(application, score),
    monthlyIncomeLower: incomeMonthly,
    limitBps: koperasiRow.dsrLimitBps,
  };
  const { dsrBps, flags: dsrFlags } = computeDsr(input);
  flags.push(...dsrFlags);
  if (score.grade === "D") flags.push("GRADE_D");
  if (selected === undefined) flags.push("NO_IDEB");
  else if (verified === undefined) flags.push("UNVERIFIED_IDEB");

  return {
    ideb,
    observations,
    dsr: {
      dsrBps,
      limitBps: koperasiRow.dsrLimitBps,
      ...monthlyInstallments(input),
      incomeMonthly,
    },
    flags,
  };
}

/** The consent check, the read and its audit row, in one application-role transaction. */
export function viewCreditReview(
  db: Db,
  columnKey: Uint8Array,
  application: ApplicationRow,
  officerUserId: string,
): Promise<CreditReviewView> {
  return db.transaction(async (tx) => {
    await requireAllConsents(tx, application.borrowerId);
    const view = await loadCreditReview(tx, columnKey, application);
    await audit(tx, {
      actorUserId: officerUserId,
      action: "credit_review.viewed",
      objectType: "application",
      objectId: application.id,
      meta: { applicationId: application.id },
    });
    return view;
  });
}

export interface SignedReview {
  id: string;
  signatureHash: string;
}

/**
 * Store the officer's signed note. The flags are recomputed here, so a client
 * cannot sign against flags it chose. A flag that needs an override fails with
 * 422 `OVERRIDE_REASON_REQUIRED` unless `overrideReason` is given.
 * `signature_hash` is the SHA-256 of the canonical JSON of everything signed.
 */
export function signCreditReview(
  db: Db,
  columnKey: Uint8Array,
  application: ApplicationRow,
  officerUserId: string,
  body: { note: string; overrideReason?: string },
  signedAt: Date,
): Promise<SignedReview> {
  return db.transaction(async (tx) => {
    await requireAllConsents(tx, application.borrowerId);
    const { dsr, flags } = await loadCreditReview(tx, columnKey, application);
    const { note, overrideReason } = body;
    if (
      overrideReason === undefined &&
      flags.some((flag) => OVERRIDE_FLAGS.some((f) => f === flag))
    ) {
      throw new ApiError(422, "OVERRIDE_REASON_REQUIRED");
    }

    const signatureHash = sha256Hex(
      canonicalJson({
        applicationId: application.id,
        officerUserId,
        dsrBps: dsr.dsrBps,
        flags,
        note,
        overrideReason: overrideReason ?? null,
        signedAt: signedAt.toISOString(),
      }),
    );
    const [row] = await tx
      .insert(creditReviews)
      .values({
        applicationId: application.id,
        officerUserId,
        dsrBps: dsr.dsrBps,
        flags,
        note,
        overrideReason: overrideReason ?? null,
        signedAt,
        signatureHash,
      })
      .returning({ id: creditReviews.id });
    if (!row) throw new Error("credit review insert returned no row");
    await audit(tx, {
      actorUserId: officerUserId,
      action: "credit_review.signed",
      objectType: "credit_review",
      objectId: row.id,
      meta: { applicationId: application.id, reviewId: row.id },
    });
    return { id: row.id, signatureHash };
  });
}
