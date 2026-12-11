/**
 * Level 1 credit score: the PRD §4 variables a bank statement can prove.
 *
 * PRD §4.1 weighs cash-flow stability 35, free cash flow 25, koperasi field
 * validation 20, utility discipline 10 and an FDC/Pusdafil check 10. Level 1
 * has no koperasi, so that variable is left out; the credit check counts only
 * when a report is supplied. The score is the weighted average over the PRD
 * weights of the variables measured. Grades, limits and rates follow §4.2.
 */

import { monthlyInstallmentUnits } from "../economics";
import type { BankStatement, BankTransaction } from "../evidence";
import { dayNumber, type ExtractedFeatures } from "../features";
import { GRADE_LIMIT_BPS, LENDER_APR_BPS, SEGMENT_PARAMS } from "../lending";
import { toUnits } from "../money";
import { lin } from "./linear";
import { gradeForScore, toIcsInput } from "./score";
import { stabilityScore } from "./subscores";
import type { Grade } from "./types";

const { minPrincipal, maxPrincipal } = SEGMENT_PARAMS.micro;

export const DIRECT_RULES = {
  version: "l1-3.0.0",
  weights: { stability: 35, cashflow: 25, utility: 10, external: 10 },
  /** ASSUMPTION: the PRD gives no scale for a loan under special mention. */
  specialMentionScore: 50,
  limitBps: GRADE_LIMIT_BPS,
  /** PRD §4.1. */
  minDscr: 1.3,
  /** ASSUMPTION (PRD gives no scale): DSCR 1,0x scores 0 and 2,0x scores 100. */
  dscrFor0: 1,
  dscrFor100: 2,
  /** Six months of statement and QRIS sales (PRD v3 §2.1). */
  months: 6,
  monthDays: 30,
  /** The eligibility gate: QRIS money in each of this many months. */
  qrisMonths: 6,
  principalStep: 100_000,
  /** Payments that show utility discipline (PRD §4.1: electricity, telecom). */
  utility:
    /listrik|\bpln\b|\bpdam\b|telkom|indihome|internet|wifi|pulsa|paket data|indosat|xl axiata/i,
} as const;

export type DirectRejectReason =
  | "DEFAULTED"
  | "ARREARS"
  | "ANOMALY"
  | "GRADE_D"
  | "DSCR_TOO_LOW"
  | "BELOW_MINIMUM"
  /** PRD v3 §2.1: QRIS has not been used for six months. */
  | "QRIS_REQUIRED";

export interface DirectScore {
  score: number;
  grade: Grade;
  subscores: {
    stability: number;
    cashflow: number;
    utility: number;
    /** Absent when no credit report was checked. */
    external?: number;
  };
  /** Business income per month over the window. */
  monthlyRevenue: number;
  /** Free cash flow over all debt service, for the amount lent (or asked). */
  dscr: number;
  /** What may be lent; 0 when refused. */
  principal: number;
  rejectReason: DirectRejectReason | null;
  rulesVersion: string;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** Months of the window with at least one electricity, water or phone payment. */
export function utilityMonths(
  transactions: readonly BankTransaction[],
  window: { start: string; end: string },
): number {
  const start = dayNumber(window.start);
  const months = new Set<number>();
  for (const tx of transactions) {
    if (tx.direction !== "out") continue;
    if (tx.date < window.start || tx.date > window.end) continue;
    if (
      !DIRECT_RULES.utility.test(`${tx.description} ${tx.counterpartyName}`)
    ) {
      continue;
    }
    const month = Math.floor(
      (dayNumber(tx.date) - start) / DIRECT_RULES.monthDays,
    );
    months.add(Math.min(month, DIRECT_RULES.months - 1));
  }
  return months.size;
}

/** Months of the window with at least one day of QRIS money. */
export function qrisMonths(
  settlements: ReadonlyArray<{ date: string }>,
  window: { start: string; end: string },
): number {
  const start = dayNumber(window.start);
  const months = new Set<number>();
  for (const row of settlements) {
    if (row.date < window.start || row.date > window.end) continue;
    const month = Math.floor(
      (dayNumber(row.date) - start) / DIRECT_RULES.monthDays,
    );
    months.add(Math.min(month, DIRECT_RULES.months - 1));
  }
  return months.size;
}

export const belowQrisGate = (months: number | undefined): boolean =>
  months !== undefined && months < DIRECT_RULES.qrisMonths;

/**
 * The installment of a loan at the highest rate it may get, in whole Rupiah:
 * the highest a lender may set, or the borrower's own limit when lower.
 */
function installmentAtMaxRate(
  principal: number,
  termMonths: number,
  aprBps: number = LENDER_APR_BPS.max,
): number {
  return (
    Number(
      monthlyInstallmentUnits(
        toUnits(principal),
        Math.min(aprBps, LENDER_APR_BPS.max),
        termMonths,
      ),
    ) / 100
  );
}

/**
 * The PRD §4.1 variables and the grade they make, shared by both products. Only
 * the debt service coverage differs between them, so the caller supplies it.
 */
export function assess(input: {
  statement: BankStatement;
  features: ExtractedFeatures;
  dscr: number;
  /** Business income per month; none means nothing can be judged. */
  revenue: number;
  defaultedBefore: boolean;
  externalCheck?: "clear" | "special_mention" | "arrears";
}) {
  const { statement, features } = input;
  const { months, weights } = DIRECT_RULES;
  const subscores: DirectScore["subscores"] = {
    stability: Math.round(stabilityScore(toIcsInput(features))),
    cashflow: Math.round(
      lin(input.dscr, DIRECT_RULES.dscrFor0, 0, DIRECT_RULES.dscrFor100, 100),
    ),
    utility: Math.round(
      (utilityMonths(statement.transactions, features.window) / months) * 100,
    ),
  };
  if (input.externalCheck) {
    subscores.external = {
      clear: 100,
      special_mention: DIRECT_RULES.specialMentionScore,
      arrears: 0,
    }[input.externalCheck];
  }
  const measured = Object.entries(subscores) as Array<
    [keyof typeof weights, number]
  >;
  const score = Math.round(
    sum(measured.map(([key, value]) => weights[key] * value)) /
      sum(measured.map(([key]) => weights[key])),
  );
  const blocked =
    features.anomalies.some((a) => a.severity === "blocking") ||
    input.revenue <= 0;
  let grade: Grade = gradeForScore(score);
  // PRD §4.2: circular transfers cannot grade above C.
  if (
    features.anomalies.some((a) => a.code === "CIRCULAR_TRANSFER") &&
    (grade === "A" || grade === "B")
  ) {
    grade = "C";
  }
  if (input.defaultedBefore || input.externalCheck === "arrears" || blocked) {
    grade = "D";
  }
  return { score, grade, subscores, blocked };
}

export function scoreDirect(input: {
  statement: BankStatement;
  features: ExtractedFeatures;
  requested: number;
  /** Monthly installments, 3 to 36; `RangeError` outside that. */
  termMonths: number;
  /** The borrower has a loan in default on this platform. */
  defaultedBefore: boolean;
  /** The verdict of the check against other lenders, when one was made. */
  externalCheck?: "clear" | "special_mention" | "arrears";
  /** Months of the window with QRIS sales; the gate is off when left out. */
  qrisMonths?: number;
  /**
   * The highest rate the borrower said they can pay. No lender may set a rate
   * above it, so the request is sized at it when it is below the top rate.
   */
  maxAprBps?: number;
}): DirectScore {
  const { features, requested, termMonths } = input;
  const { months } = DIRECT_RULES;
  // The rate is not known when the borrower asks: the first lender sets it, 7,5% to 12%. Principal
  // and debt service are sized at 12%, so any rate a lender picks stays affordable. The
  // installment is the same every month, so a month of debt service is one installment.
  const installmentOf = (principal: number) =>
    installmentAtMaxRate(
      Math.max(0, Math.floor(principal)),
      termMonths,
      input.maxAprBps,
    );
  const perRupiah = installmentOf(10_000_000) / 10_000_000;
  const revenue = sum(features.inferred.monthlyIncome) / months;
  // Every non-loan debit is operating or living cost.
  const freeCashFlow = revenue - sum(features.observed.weeklyOut) / months;
  const existingDebt =
    sum(
      features.creditObservations
        .filter((tx) => tx.direction === "out")
        .map((tx) => tx.amount),
    ) / months;
  const dscrFor = (principal: number) => {
    const service = existingDebt + installmentOf(principal);
    return service > 0 ? Math.max(0, freeCashFlow) / service : 0;
  };

  const askedDscr = dscrFor(Math.min(requested, maxPrincipal));
  const arrears = input.externalCheck === "arrears";
  const { score, grade, subscores, blocked } = assess({
    ...input,
    dscr: askedDscr,
    revenue,
  });

  const base = {
    score,
    subscores,
    monthlyRevenue: Math.round(revenue),
    rulesVersion: DIRECT_RULES.version,
  };
  const refuse = (rejectReason: DirectRejectReason): DirectScore => ({
    ...base,
    grade,
    dscr: askedDscr,
    principal: 0,
    rejectReason,
  });

  if (input.defaultedBefore) return refuse("DEFAULTED");
  if (arrears) return refuse("ARREARS");
  if (blocked) return refuse("ANOMALY");
  if (belowQrisGate(input.qrisMonths)) return refuse("QRIS_REQUIRED");
  if (grade === "D") return refuse("GRADE_D");

  const newServiceAllowed =
    Math.max(0, freeCashFlow) / DIRECT_RULES.minDscr - existingDebt;
  const dscrLimit = Math.max(0, newServiceAllowed / perRupiah);
  const revenueLimit = (revenue * DIRECT_RULES.limitBps[grade]) / 10_000;
  const step = DIRECT_RULES.principalStep;
  let principal =
    Math.floor(
      Math.min(requested, maxPrincipal, revenueLimit, dscrLimit) / step,
    ) * step;
  // The limit above scales linearly; the installment rounds up to a whole Rupiah.
  while (
    principal >= minPrincipal &&
    dscrFor(principal) < DIRECT_RULES.minDscr
  ) {
    principal -= step;
  }
  if (principal < minPrincipal) {
    return refuse(dscrLimit < minPrincipal ? "DSCR_TOO_LOW" : "BELOW_MINIMUM");
  }
  return {
    ...base,
    grade,
    dscr: dscrFor(principal),
    principal,
    rejectReason: null,
  };
}
