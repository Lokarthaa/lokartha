/**
 * Six months of features (PRD v3 gate: six months of data). The extractor reads
 * one 91 day window; this reads it twice, back to back, and joins the results,
 * so the extractor's own rules stay as they are.
 */
import { hashCanonical } from "../canonical";
import type {
  ExtractedFeatures,
  ExtractorInput,
  FeatureExtractor,
} from "./rule-based";
import { addDays, WINDOW_DAYS } from "./window";

export const HISTORY_DAYS = 2 * WINDOW_DAYS;

const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

export function extractHistory(
  extractor: FeatureExtractor,
  input: ExtractorInput,
): ExtractedFeatures {
  return combineHistory(
    extractor.extract(input),
    extractor.extract(olderInput(input)),
  );
}

/** The input for the 91 days before the recent window. */
export function olderInput(input: ExtractorInput): ExtractorInput {
  return {
    ...input,
    applicant: {
      ...input.applicant,
      applicationDate: addDays(input.applicant.applicationDate, -WINDOW_DAYS),
    },
  };
}

/** Joins the features of two back-to-back windows into six months of history. */
export function combineHistory(
  recent: ExtractedFeatures,
  older: ExtractedFeatures,
): ExtractedFeatures {
  const both = <T>(pick: (f: ExtractedFeatures) => readonly T[]): T[] => [
    ...pick(older),
    ...pick(recent),
  ];
  const weeklyIncome = both((f) => f.inferred.weeklyIncome);
  const weeklySalaryIncome = both((f) => f.inferred.weeklySalaryIncome);
  const income = total(weeklyIncome);
  const mean = (pick: (f: ExtractedFeatures) => number) =>
    (pick(older) + pick(recent)) / 2;
  const sum = (pick: (f: ExtractedFeatures) => number) =>
    pick(older) + pick(recent);
  const seen = new Set<string>();
  // The recent window's wording wins when both report the same anomaly.
  const anomalies = [...recent.anomalies, ...older.anomalies].filter(
    (anomaly) => {
      if (seen.has(anomaly.code)) return false;
      seen.add(anomaly.code);
      return true;
    },
  );
  const { outputHash: _, ...base } = recent;
  const body: Omit<ExtractedFeatures, "outputHash"> = {
    ...base,
    window: { start: older.window.start, end: recent.window.end },
    observed: {
      ...recent.observed,
      weeklyIn: both((f) => f.observed.weeklyIn),
      weeklyOut: both((f) => f.observed.weeklyOut),
      activeDaysPerWeek: both((f) => f.observed.activeDaysPerWeek),
      uniqueCounterpartiesIn: Math.max(
        older.observed.uniqueCounterpartiesIn,
        recent.observed.uniqueCounterpartiesIn,
      ),
      coverageDays: sum((f) => f.observed.coverageDays),
      balanceContinuous:
        older.observed.balanceContinuous && recent.observed.balanceContinuous,
      sourceCount: Math.max(
        older.observed.sourceCount,
        recent.observed.sourceCount,
      ),
    },
    inferred: {
      transactions: both((f) => f.inferred.transactions),
      weeklyIncome,
      monthlyIncome: both((f) => f.inferred.monthlyIncome),
      weeklySalaryIncome,
      salaryPayments: both((f) => f.inferred.salaryPayments),
      salaryShare: income === 0 ? 0 : total(weeklySalaryIncome) / income,
      incomeConfident: sum((f) => f.inferred.incomeConfident),
      incomeAll: sum((f) => f.inferred.incomeAll),
      businessExpense: sum((f) => f.inferred.businessExpense),
      otherDebits: sum((f) => f.inferred.otherDebits),
      negativeMonths: sum((f) => f.inferred.negativeMonths),
      avgIncomingConfidence: mean((f) => f.inferred.avgIncomingConfidence),
      uniquePayersPerMonth: mean((f) => f.inferred.uniquePayersPerMonth),
    },
    anomalies,
    creditObservations: both((f) => f.creditObservations),
    needsManualReview: older.needsManualReview || recent.needsManualReview,
  };
  return { ...body, outputHash: hashCanonical(body) };
}
