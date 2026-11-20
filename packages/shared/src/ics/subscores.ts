import { roundConfidence } from "../features";
import { lin } from "./linear";
import { ICS_RULES_V1 as R } from "./rules";
import type { IcsInput } from "./types";

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : sum(values) / values.length;
}

/** Population CV (std / mean); `null` when the mean is not positive. */
export function coefficientOfVariation(
  values: readonly number[],
): number | null {
  const m = mean(values);
  if (!(m > 0)) return null;
  const variance = mean(values.map((v) => (v - m) ** 2));
  return Math.sqrt(variance) / m;
}

/** Least-squares slope of the series per step, as a percent of its mean; 0 without income. */
export function trendPercentPerWeek(values: readonly number[]): number {
  const n = values.length;
  const m = mean(values);
  if (n < 2 || !(m > 0)) return 0;
  const xMean = (n - 1) / 2;
  let num = 0;
  let den = 0;
  values.forEach((v, i) => {
    num += (i - xMean) * (v - m);
    den += (i - xMean) ** 2;
  });
  return (num / den / m) * 100;
}

/** Pay stability: CV of the individual salary credits. No pay scores 0, a single pay scores 100. */
export function payStabilityScore(payments: readonly number[]): number {
  if (payments.length === 0) return 0;
  if (payments.length === 1) return (payments[0] ?? 0) > 0 ? 100 : 0;
  const cv = coefficientOfVariation(payments);
  if (cv === null) return 0;
  return lin(cv, R.stability.cvFor0, 0, R.stability.cvFor100, 100);
}

/** Sales stability: weekly CV of the non-salary income. No sales scores 0. */
export function salesStabilityScore(input: IcsInput): number {
  const sales = input.weeklyIncome.map((v, i) =>
    Math.max(0, v - (input.weeklySalaryIncome[i] ?? 0)),
  );
  const cv = coefficientOfVariation(sales);
  if (cv === null) return 0;
  return lin(cv, R.stability.cvFor0, 0, R.stability.cvFor100, 100);
}

/**
 * Stability blends the two sources by salary share, so there is no cliff where income switches
 * from sales to salary: share * pay stability + (1 - share) * sales stability.
 */
export function stabilityScore(input: IcsInput): number {
  const share = input.salaryShare;
  const pay = share > 0 ? payStabilityScore(input.salaryPayments) : 0;
  const sales = share < 1 ? salesStabilityScore(input) : 0;
  return share * pay + (1 - share) * sales;
}

/** Pattern and trend: 0.4 trend, 0.4 active days, 0.2 payer diversity. */
export function patternScore(input: IcsInput): number {
  const p = R.pattern;
  const hasIncome = mean(input.weeklyIncome) > 0;
  const trend = hasIncome
    ? lin(
        trendPercentPerWeek(input.weeklyIncome),
        p.trendPercentFor0,
        0,
        p.trendPercentFor100,
        100,
      )
    : 0;
  const active = lin(
    mean(input.activeDaysPerWeek),
    p.activeDaysFor0,
    0,
    p.activeDaysFor100,
    100,
  );
  const diversity = lin(
    input.uniquePayersPerMonth,
    p.payersFor0,
    0,
    p.payersFor100,
    100,
  );
  return (
    (p.weights.trend * trend +
      p.weights.activeDays * active +
      p.weights.diversity * diversity) /
    100
  );
}

/** Operating cash flow: margin scale minus a penalty per negative month. No income scores 0. */
export function cashflowScore(input: IcsInput): number {
  const income = sum(input.weeklyIncome);
  if (!(income > 0)) return 0;
  const margin = (income - input.businessExpense) / income;
  const base = lin(margin, 0, 0, R.cashflow.marginFor100, 100);
  return Math.max(
    0,
    base - R.cashflow.negativeMonthPenalty * input.negativeMonths,
  );
}

const ANOMALY_PENALTY = {
  QRIS_MISMATCH: R.evidence.qrisMismatch,
  CIRCULAR_TRANSFER: R.evidence.circularTransfer,
  PRE_APPLICATION_SPIKE: R.evidence.preApplicationSpike,
  PERIOD_GAP: R.evidence.periodGap,
  BALANCE_DISCONTINUITY: R.evidence.balanceDiscontinuity,
} as const;

/** True when the account is too young, or its age is unknown. */
export function isYoungAccount(accountAgeMonths: number | null): boolean {
  return (
    accountAgeMonths === null ||
    accountAgeMonths < R.evidence.youngAccountBelowMonths
  );
}

/** Evidence quality: 100 minus the penalties for each anomaly and weak source. */
export function evidenceScore(input: IcsInput): number {
  const e = R.evidence;
  let score = 100;
  for (const a of input.anomalies) {
    if (a.code in ANOMALY_PENALTY) {
      score -= ANOMALY_PENALTY[a.code as keyof typeof ANOMALY_PENALTY];
    } else if (a.code === "LOW_CONFIDENCE") {
      score -= Math.max(
        0,
        (e.lowConfidenceBaseline -
          roundConfidence(input.avgIncomingConfidence)) *
          e.lowConfidencePerPoint,
      );
    }
  }
  if (input.sourceCount <= 1) score -= e.singleSource;
  if (isYoungAccount(input.accountAgeMonths)) score -= e.youngAccount;
  return Math.max(0, score);
}
