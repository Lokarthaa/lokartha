import type { AnomalyCode } from "../features/anomalies";

export type Grade = "A" | "B" | "C" | "D";

export type Recommendation =
  | "approve"
  | "approve_with_second_source"
  | "joint_liability_or_resurvey"
  | "reject";

export interface IcsAnomaly {
  code: AnomalyCode;
  severity: "blocking" | "high" | "medium";
}

/**
 * The only data scoring may read: cash-flow aggregates of the credit-free view.
 * Deliberately has no per-transaction data, balances or credit fields, so adding or removing a
 * loan cannot change it by any route other than the aggregates themselves. The extractor version
 * and rules hash are constants of the extractor, not of the applicant's data.
 */
export interface IcsInput {
  weeklyIncome: number[];
  monthlyIncome: number[];
  /** The salary (gaji) part of `weeklyIncome`; the rest is sales. */
  weeklySalaryIncome: number[];
  /** Amount of each individual salary credit in the window. */
  salaryPayments: number[];
  salaryShare: number;
  incomeConfident: number;
  incomeAll: number;
  businessExpense: number;
  otherDebits: number;
  negativeMonths: number;
  avgIncomingConfidence: number;
  uniquePayersPerMonth: number;
  activeDaysPerWeek: number[];
  sourceCount: number;
  accountAgeMonths: number | null;
  anomalies: IcsAnomaly[];
  /** Version and rules hash of the extractor that produced these aggregates. */
  extractorVersion: string;
  extractorHash: `0x${string}`;
}

export const REASON_CODES = [
  "ACCOUNT_NAME_MISMATCH",
  "ACCOUNT_REUSED",
  "CIRCULAR_TRANSFER",
  "PRE_APPLICATION_SPIKE",
  "PERIOD_GAP",
  "BALANCE_DISCONTINUITY",
  "QRIS_MISMATCH",
  "LOW_CONFIDENCE",
  "SINGLE_SOURCE",
  "ACCOUNT_AGE_SHORT",
  "NO_INCOME",
  "STABILITY_WEAK",
  "CASHFLOW_WEAK",
  "NEGATIVE_CASHFLOW_MONTHS",
  "GRADE_CAPPED_BY_ANOMALY",
  "GRADE_D_BLOCKED",
  "GRADE_D_LOW_SCORE",
  "LIMIT_REDUCED_BY_CASHFLOW",
  "LIMIT_CAPPED_AT_MAXIMUM",
  "LIMIT_BELOW_MINIMUM",
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];

export interface Reason {
  code: ReasonCode;
  params: Record<string, string | number>;
  message: string;
}

export interface IcsSubscores {
  stability: number;
  trend: number;
  cashflow: number;
  evidence: number;
}

export interface ConfidenceBand {
  lower: number;
  upper: number;
  label: "tinggi" | "sedang" | "rendah";
}

export interface IcsResult {
  score: number;
  subscores: IcsSubscores;
  grade: Grade;
  recommendation: Recommendation;
  /** Rupiah, a multiple of Rp100.000; 0 when rejected. */
  limit: number;
  /** Monthly installments the loan should run, 3 to 36; 0 when rejected. */
  recommendedMonths: number;
  confidenceBand: ConfidenceBand;
  needsManualReview: boolean;
  reasons: Reason[];
  rulesVersion: string;
  /** Exactly which rules produced this result, for audit. */
  versions: {
    rules: string;
    rulesHash: `0x${string}`;
    extractor: string;
    extractorHash: `0x${string}`;
  };
  /** The annual rates (basis points) that sized the loan, echoed from the options or defaults. */
  aprBpsByGrade: { A: number; B: number; C: number };
}

export interface IcsOptions {
  aprBpsByGrade?: { A: number; B: number; C: number };
}
