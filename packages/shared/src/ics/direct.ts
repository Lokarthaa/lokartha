/**
 * Level 1 credit score: the PRD §4 variables a bank statement can prove.
 *
 * PRD §4.1 weighs cash-flow stability 35, free cash flow 25, koperasi field
 * validation 20, utility discipline 10 and an FDC/Pusdafil check 10. Level 1
 * has no koperasi and no FDC source, so the score is the weighted average over
 * the three remaining PRD weights. Grades, limits and rates follow §4.2.
 */
import type { BankStatement, BankTransaction } from "../evidence";
import { dayNumber, type ExtractedFeatures } from "../features";
import {
  buildSchedule,
  GRADE_APR_BPS,
  GRADE_LIMIT_BPS,
  SEGMENT_PARAMS,
} from "../lending";
import { lin } from "./linear";
import { gradeForScore, toIcsInput } from "./score";
import { stabilityScore } from "./subscores";
import type { Grade } from "./types";

const { minPrincipal, maxPrincipal } = SEGMENT_PARAMS.micro;

export const DIRECT_RULES = {
  version: "l1-1.0.0",
  weights: { stability: 35, cashflow: 25, utility: 10 },
  limitBps: GRADE_LIMIT_BPS,
  /** PRD §4.1. */
  minDscr: 1.3,
  /** ASSUMPTION (PRD gives no scale): DSCR 1,0x scores 0 and 2,0x scores 100. */
  dscrFor0: 1,
  dscrFor100: 2,
  months: 3,
  monthDays: 30,
  principalStep: 100_000,
  /** Payments that show utility discipline (PRD §4.1: electricity, telecom). */
  utility:
    /listrik|\bpln\b|\bpdam\b|telkom|indihome|internet|wifi|pulsa|paket data|indosat|xl axiata/i,
} as const;

export type DirectRejectReason =
  | "DEFAULTED"
  | "ANOMALY"
  | "GRADE_D"
  | "DSCR_TOO_LOW"
  | "BELOW_MINIMUM";

export interface DirectScore {
  score: number;
  grade: Grade;
  subscores: { stability: number; cashflow: number; utility: number };
  /** Business income per month over the window. */
  monthlyRevenue: number;
  /** Free cash flow over all debt service, for the amount lent (or asked). */
  dscr: number;
  /** What may be lent; 0 when refused. */
  principal: number;
  aprBps: number;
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

/** Everything repaid on a loan, per rupiah lent, at a grade's rate. */
function dueFactor(aprBps: number, tenorDays: number): number {
  const sample = 10_000_000;
  const rows = buildSchedule({
    principal: sample,
    aprBps,
    tenorDays,
    repayment: "weekly",
    startDate: "2026-01-01",
  });
  return sum(rows.map((row) => row.amount)) / sample;
}

export function scoreDirect(input: {
  statement: BankStatement;
  features: ExtractedFeatures;
  requested: number;
  tenorDays: number;
  /** The borrower has a loan in default on this platform. */
  defaultedBefore: boolean;
}): DirectScore {
  const { statement, features, requested, tenorDays } = input;
  const { months, monthDays } = DIRECT_RULES;
  const revenue = sum(features.inferred.monthlyIncome) / months;
  // Every non-loan debit is operating or living cost.
  const freeCashFlow = revenue - sum(features.observed.weeklyOut) / months;
  const existingDebt =
    sum(
      features.creditObservations
        .filter((tx) => tx.direction === "out")
        .map((tx) => tx.amount),
    ) / months;
  // A term shorter than a month is repaid inside one month.
  const perMonth = monthDays / Math.max(tenorDays, monthDays);
  const dscrFor = (principal: number, aprBps: number) => {
    const service =
      existingDebt + principal * dueFactor(aprBps, tenorDays) * perMonth;
    return service > 0 ? Math.max(0, freeCashFlow) / service : 0;
  };

  const askedDscr = dscrFor(Math.min(requested, maxPrincipal), GRADE_APR_BPS.C);
  const subscores = {
    stability: Math.round(stabilityScore(toIcsInput(features))),
    cashflow: Math.round(
      lin(askedDscr, DIRECT_RULES.dscrFor0, 0, DIRECT_RULES.dscrFor100, 100),
    ),
    utility: Math.round(
      (utilityMonths(statement.transactions, features.window) / months) * 100,
    ),
  };
  const { weights } = DIRECT_RULES;
  const total = sum(Object.values(weights));
  const score = Math.round(
    (weights.stability * subscores.stability +
      weights.cashflow * subscores.cashflow +
      weights.utility * subscores.utility) /
      total,
  );

  const anomalies = features.anomalies;
  const blocked =
    anomalies.some((a) => a.severity === "blocking") || revenue <= 0;
  let grade: Grade = gradeForScore(score);
  // PRD §4.2: circular transfers cannot grade above C.
  if (
    anomalies.some((a) => a.code === "CIRCULAR_TRANSFER") &&
    (grade === "A" || grade === "B")
  ) {
    grade = "C";
  }
  if (input.defaultedBefore || blocked) grade = "D";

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
    aprBps: GRADE_APR_BPS.C,
    rejectReason,
  });

  if (input.defaultedBefore) return refuse("DEFAULTED");
  if (blocked) return refuse("ANOMALY");
  if (grade === "D") return refuse("GRADE_D");

  const aprBps = GRADE_APR_BPS[grade];
  const newServiceAllowed =
    Math.max(0, freeCashFlow) / DIRECT_RULES.minDscr - existingDebt;
  const dscrLimit = Math.max(
    0,
    newServiceAllowed / (dueFactor(aprBps, tenorDays) * perMonth),
  );
  const revenueLimit = (revenue * DIRECT_RULES.limitBps[grade]) / 10_000;
  const step = DIRECT_RULES.principalStep;
  const principal =
    Math.floor(
      Math.min(requested, maxPrincipal, revenueLimit, dscrLimit) / step,
    ) * step;
  if (principal < minPrincipal) {
    return refuse(dscrLimit < minPrincipal ? "DSCR_TOO_LOW" : "BELOW_MINIMUM");
  }
  return {
    ...base,
    grade,
    dscr: dscrFor(principal, aprBps),
    principal,
    aprBps,
    rejectReason: null,
  };
}
