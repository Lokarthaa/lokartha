import { WINDOW_DAYS, WINDOW_WEEKS } from "../features/window";
import { LOAN_MONTHS } from "../lending/params";

/**
 * Alternative ICS rules, version 1. Every threshold, weight, penalty and limit lives here so the
 * hash below covers them. Change anything: bump `ICS_RULES_VERSION` and refresh `ICS_RULES_HASH`.
 * Weights and percentages are whole numbers so scoring stays free of float drift.
 */
export const ICS_RULES_V1 = {
  weights: { stability: 35, trend: 15, cashflow: 25, evidence: 25 },
  stability: { cvFor0: 0.8, cvFor100: 0.2 },
  pattern: {
    weights: { trend: 40, activeDays: 40, diversity: 20 },
    trendPercentFor0: -3,
    trendPercentFor100: 2,
    activeDaysFor0: 2,
    activeDaysFor100: 6,
    payersFor0: 5,
    payersFor100: 30,
  },
  cashflow: { marginFor100: 0.3, negativeMonthPenalty: 25 },
  evidence: {
    qrisMismatch: 20,
    singleSource: 15,
    youngAccount: 15,
    youngAccountBelowMonths: 6,
    lowConfidenceBaseline: 0.8,
    lowConfidencePerPoint: 100,
    circularTransfer: 25,
    preApplicationSpike: 15,
    periodGap: 30,
    balanceDiscontinuity: 30,
  },
  grades: { A: 80, B: 65, C: 50 },
  blockingSeverity: "blocking",
  maxGradeByAnomaly: { CIRCULAR_TRANSFER: "C" },
  confidenceLabels: { tinggi: 0.9, sedang: 0.75 },
  window: { days: WINDOW_DAYS, weeks: WINDOW_WEEKS, monthDays: 30 },
  limit: {
    percentOfMonthlyLowerByGrade: { A: 35, B: 25, C: 15 },
    min: 2_000_000,
    max: 25_000_000,
    step: 100_000,
  },
  term: { minMonths: LOAN_MONTHS.min, maxMonths: LOAN_MONTHS.max },
  cashflowCapShare: 0.3,
  /** A subscore below this earns a weakness reason. */
  weakSubscoreBelow: 50,
} as const;

export const ICS_RULES_VERSION = "ics-1.2.0";

export const ICS_RULES_HASH: `0x${string}` =
  "0x00df87275805ea1ce1648ee24cc3ec2bc21371c4d6abb7d8c9959a84abbecac2";
