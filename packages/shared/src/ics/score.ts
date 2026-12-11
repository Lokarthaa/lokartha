import { monthlyInstallmentUnits } from "../economics";
import type { ExtractedFeatures } from "../features";
import { roundConfidence } from "../features";
import { GRADE_APR_BPS } from "../lending/params";
import { toUnits } from "../money";
import { makeReason } from "./reasons";
import { ICS_RULES_HASH, ICS_RULES_VERSION, ICS_RULES_V1 as R } from "./rules";
import { IcsInputSchema } from "./schemas";
import {
  cashflowScore,
  evidenceScore,
  isYoungAccount,
  patternScore,
  stabilityScore,
} from "./subscores";
import type {
  ConfidenceBand,
  Grade,
  IcsInput,
  IcsOptions,
  IcsResult,
  Reason,
  Recommendation,
} from "./types";

type PricedGrade = "A" | "B" | "C";

/** The koperasi pool's grade rates; they sit inside the 7,5% to 12% range of `LoanMath`. */
const DEFAULT_APR_BPS: Record<PricedGrade, number> = GRADE_APR_BPS;
const GRADE_RANK: Record<Grade, number> = { A: 0, B: 1, C: 2, D: 3 };
const RECOMMENDATION: Record<Grade, Recommendation> = {
  A: "approve",
  B: "approve_with_second_source",
  C: "joint_liability_or_resurvey",
  D: "reject",
};

/** Projects extractor output onto the cash-flow aggregates ICS may read. Arrays are copied. */
export function toIcsInput(f: ExtractedFeatures): IcsInput {
  const { inferred, observed } = f;
  return {
    weeklyIncome: [...inferred.weeklyIncome],
    monthlyIncome: [...inferred.monthlyIncome],
    weeklySalaryIncome: [...inferred.weeklySalaryIncome],
    salaryPayments: [...inferred.salaryPayments],
    salaryShare: inferred.salaryShare,
    incomeConfident: inferred.incomeConfident,
    incomeAll: inferred.incomeAll,
    businessExpense: inferred.businessExpense,
    otherDebits: inferred.otherDebits,
    negativeMonths: inferred.negativeMonths,
    avgIncomingConfidence: inferred.avgIncomingConfidence,
    uniquePayersPerMonth: inferred.uniquePayersPerMonth,
    activeDaysPerWeek: [...observed.activeDaysPerWeek],
    sourceCount: observed.sourceCount,
    accountAgeMonths: observed.accountAgeMonths,
    anomalies: f.anomalies.map((a) => ({ code: a.code, severity: a.severity })),
    extractorVersion: f.modelVersion,
    extractorHash: f.modelHash,
  };
}

export function gradeForScore(score: number): Grade {
  if (score >= R.grades.A) return "A";
  if (score >= R.grades.B) return "B";
  if (score >= R.grades.C) return "C";
  return "D";
}

function monthlyFromWindow(rupiah: number): number {
  return Math.floor((rupiah * R.window.monthDays) / R.window.days);
}

function confidenceBand(input: IcsInput): ConfidenceBand {
  const lower = monthlyFromWindow(input.incomeConfident);
  const upper = Math.max(lower, monthlyFromWindow(input.incomeAll));
  const ratio = upper === 0 ? 0 : lower / upper;
  const label =
    ratio >= R.confidenceLabels.tinggi
      ? "tinggi"
      : ratio >= R.confidenceLabels.sedang
        ? "sedang"
        : "rendah";
  return { lower, upper, label };
}

function floorToStep(rupiah: number): number {
  return Math.floor(rupiah / R.limit.step) * R.limit.step;
}

/** Largest Rp100.000 step in 0..maxSteps whose longest-term installment fits the cap. */
function largestStepFittingLongestTerm(
  maxSteps: number,
  aprBps: number,
  capUnits: bigint,
): number {
  let lo = 0;
  let hi = maxSteps;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const installment = monthlyInstallmentUnits(
      toUnits(mid * R.limit.step),
      aprBps,
      R.term.maxMonths,
    );
    if (installment <= capUnits) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function smallestFittingTerm(
  limit: number,
  aprBps: number,
  capUnits: bigint,
): number | null {
  const principal = toUnits(limit);
  for (let t = R.term.minMonths; t <= R.term.maxMonths; t++) {
    if (monthlyInstallmentUnits(principal, aprBps, t) <= capUnits) return t;
  }
  return null;
}

interface Sizing {
  limit: number;
  recommendedMonths: number;
  desired: number;
  reduced: boolean;
  capped: boolean;
}

/** Limit and term for a priced grade. The limit may come back below the minimum. */
function sizeLoan(
  input: IcsInput,
  grade: PricedGrade,
  lowerMonthly: number,
  aprBps: number,
): Sizing {
  const share = R.limit.percentOfMonthlyLowerByGrade[grade];
  const uncapped = Math.floor((lowerMonthly * share) / 100);
  const capped = uncapped > R.limit.max;
  const desired = floorToStep(Math.min(uncapped, R.limit.max));

  // Net cash flow of the window, scaled to a 30-day month like the confidence band.
  const netMonthly = Math.max(
    0,
    monthlyFromWindow(
      input.incomeConfident - input.businessExpense - input.otherDebits,
    ),
  );
  const capPercent = Math.round(R.cashflowCapShare * 100);
  const capUnits = (toUnits(netMonthly) * BigInt(capPercent)) / 100n;

  const fitting = smallestFittingTerm(desired, aprBps, capUnits);
  if (fitting !== null || desired === 0) {
    return {
      limit: desired,
      recommendedMonths: fitting ?? 0,
      desired,
      reduced: false,
      capped,
    };
  }

  const steps = largestStepFittingLongestTerm(
    desired / R.limit.step,
    aprBps,
    capUnits,
  );
  const limit = steps * R.limit.step;
  return {
    limit,
    recommendedMonths:
      limit === 0
        ? 0
        : (smallestFittingTerm(limit, aprBps, capUnits) ?? R.term.maxMonths),
    desired,
    reduced: true,
    capped,
  };
}

function needsManualReview(input: IcsInput): boolean {
  return input.anomalies.some(
    (a) =>
      a.severity === "blocking" ||
      a.severity === "high" ||
      a.code === "LOW_CONFIDENCE",
  );
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Alternative ICS: a pure function of cash-flow aggregates. It never sees credit data.
 * Throws a ZodError when the input is not a valid set of aggregates.
 */
export function scoreIcs(raw: IcsInput, opts: IcsOptions = {}): IcsResult {
  const input = IcsInputSchema.parse(raw);
  const apr = opts.aprBpsByGrade ?? DEFAULT_APR_BPS;
  const subscores = {
    stability: stabilityScore(input),
    trend: patternScore(input),
    cashflow: cashflowScore(input),
    evidence: evidenceScore(input),
  };
  const w = R.weights;
  const score = Math.round(
    (w.stability * subscores.stability +
      w.trend * subscores.trend +
      w.cashflow * subscores.cashflow +
      w.evidence * subscores.evidence) /
      100,
  );

  const reasons: Reason[] = [];
  const hasIncome = input.weeklyIncome.some((v) => v > 0);
  if (!hasIncome) reasons.push(makeReason("NO_INCOME"));

  for (const a of input.anomalies) {
    reasons.push(
      a.code === "LOW_CONFIDENCE"
        ? makeReason(a.code, {
            severity: a.severity,
            avgConfidence: roundConfidence(input.avgIncomingConfidence),
          })
        : makeReason(a.code, { severity: a.severity }),
    );
  }
  if (input.sourceCount <= 1) {
    reasons.push(
      makeReason("SINGLE_SOURCE", { sourceCount: input.sourceCount }),
    );
  }
  if (isYoungAccount(input.accountAgeMonths)) {
    reasons.push(
      makeReason(
        "ACCOUNT_AGE_SHORT",
        input.accountAgeMonths === null
          ? {}
          : { months: input.accountAgeMonths },
      ),
    );
  }
  if (hasIncome && subscores.stability < R.weakSubscoreBelow) {
    reasons.push(
      makeReason("STABILITY_WEAK", { score: round1(subscores.stability) }),
    );
  }
  if (hasIncome && subscores.cashflow < R.weakSubscoreBelow) {
    reasons.push(
      makeReason("CASHFLOW_WEAK", { score: round1(subscores.cashflow) }),
    );
  }
  if (input.negativeMonths > 0) {
    reasons.push(
      makeReason("NEGATIVE_CASHFLOW_MONTHS", { months: input.negativeMonths }),
    );
  }

  let grade = gradeForScore(score);
  for (const a of input.anomalies) {
    const cap = (R.maxGradeByAnomaly as Record<string, Grade | undefined>)[
      a.code
    ];
    if (cap !== undefined && GRADE_RANK[cap] > GRADE_RANK[grade]) {
      grade = cap;
      reasons.push(
        makeReason("GRADE_CAPPED_BY_ANOMALY", {
          maxGrade: cap,
          anomaly: a.code,
        }),
      );
    }
  }
  const blocking = input.anomalies.filter(
    (a) => a.severity === R.blockingSeverity,
  );
  if (blocking.length > 0) grade = "D";

  const band = confidenceBand(input);
  const base = {
    score,
    subscores,
    confidenceBand: band,
    needsManualReview: needsManualReview(input),
    rulesVersion: ICS_RULES_VERSION,
    versions: {
      rules: ICS_RULES_VERSION,
      rulesHash: ICS_RULES_HASH,
      extractor: input.extractorVersion,
      extractorHash: input.extractorHash,
    },
    aprBpsByGrade: { A: apr.A, B: apr.B, C: apr.C },
  };

  if (grade === "D") {
    reasons.push(
      blocking.length > 0
        ? makeReason("GRADE_D_BLOCKED", {
            anomalies: blocking.map((a) => a.code).join(","),
          })
        : makeReason("GRADE_D_LOW_SCORE", { score, minScore: R.grades.C }),
    );
    return {
      ...base,
      grade,
      recommendation: "reject",
      limit: 0,
      recommendedMonths: 0,
      reasons,
    };
  }

  const sizing = sizeLoan(input, grade, band.lower, apr[grade]);
  if (sizing.capped) {
    reasons.push(
      makeReason("LIMIT_CAPPED_AT_MAXIMUM", { maxLimit: R.limit.max }),
    );
  }
  if (sizing.reduced) {
    reasons.push(
      makeReason("LIMIT_REDUCED_BY_CASHFLOW", {
        fromLimit: sizing.desired,
        toLimit: sizing.limit,
        capPercent: Math.round(R.cashflowCapShare * 100),
      }),
    );
  }
  if (sizing.limit < R.limit.min) {
    reasons.push(
      makeReason("LIMIT_BELOW_MINIMUM", {
        limit: sizing.limit,
        minimum: R.limit.min,
      }),
    );
    return {
      ...base,
      grade,
      recommendation: "reject",
      limit: 0,
      recommendedMonths: 0,
      reasons,
    };
  }
  return {
    ...base,
    grade,
    recommendation: RECOMMENDATION[grade],
    limit: sizing.limit,
    recommendedMonths: sizing.recommendedMonths,
    reasons,
  };
}
