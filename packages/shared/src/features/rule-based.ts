import { hashCanonical } from "../canonical";
import type {
  ApplicantContext,
  BankStatement,
  PayrollSlips,
  QrisSettlements,
} from "../evidence";
import { type Anomaly, detectAnomalies, partyKey } from "./anomalies";
import { type CategoryResult, categorize, isCashDeposit } from "./categorize";
import { roundConfidence } from "./confidence";
import {
  EXTRACTOR_RULES_HASH,
  EXTRACTOR_RULES_VERSION,
  EXTRACTOR_RULES_V1 as X,
} from "./rules";
import { median } from "./stats";
import type { CategorizedTx } from "./types";
import { dayNumber, WINDOW_DAYS, WINDOW_WEEKS, windowOf } from "./window";

export interface ExtractorInput {
  statement: BankStatement;
  qris?: QrisSettlements;
  payroll?: PayrollSlips;
  applicant: ApplicantContext;
}

export interface ExtractedFeatures {
  modelVersion: string;
  modelHash: `0x${string}`;
  window: { start: string; end: string };
  observed: {
    weeklyIn: number[];
    weeklyOut: number[];
    activeDaysPerWeek: number[];
    uniqueCounterpartiesIn: number;
    coverageDays: number;
    balanceContinuous: boolean;
    sourceCount: number;
    accountAgeMonths: number | null;
  };
  inferred: {
    transactions: CategorizedTx[];
    weeklyIncome: number[];
    monthlyIncome: number[];
    /** The gaji part of `weeklyIncome`. */
    weeklySalaryIncome: number[];
    /** Amount of each individual gaji credit in the window. */
    salaryPayments: number[];
    salaryShare: number;
    incomeConfident: number;
    incomeAll: number;
    businessExpense: number;
    otherDebits: number;
    negativeMonths: number;
    avgIncomingConfidence: number;
    uniquePayersPerMonth: number;
  };
  anomalies: Anomaly[];
  creditObservations: CategorizedTx[];
  needsManualReview: boolean;
  outputHash: `0x${string}`;
}

export interface FeatureExtractor {
  readonly modelVersion: string;
  extract(input: ExtractorInput): ExtractedFeatures;
}

const MONTHS = X.window.months;
const CONFIDENT_MIN = X.confidentMin;
/** Share of a cash deposit (setor tunai) that counts toward the confident income base. */
export const CASH_DEPOSIT_CONFIDENT_FACTOR = X.cashDepositConfidentFactor;
const BLOCKING_SEVERITIES: ReadonlySet<string> = new Set(["blocking", "high"]);

function zeros(n: number): number[] {
  return new Array<number>(n).fill(0);
}

function monthBucket(offset: number): number {
  return Math.min(Math.floor(offset / X.window.monthDays), MONTHS - 1);
}

function wholeMonthsBetween(from: string, to: string): number {
  const months =
    (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
    (Number(to.slice(5, 7)) - Number(from.slice(5, 7)));
  const early = Number(to.slice(8, 10)) < Number(from.slice(8, 10));
  return Math.max(0, early ? months - 1 : months);
}

/** Days of the window that fall inside the statement period. */
function coverageOf(
  statement: BankStatement,
  window: { start: string; end: string },
): number {
  const from = Math.max(
    dayNumber(statement.periodStart),
    dayNumber(window.start),
  );
  const to = Math.min(dayNumber(statement.periodEnd), dayNumber(window.end));
  return Math.max(0, Math.min(WINDOW_DAYS, to - from + 1));
}

/** True when at least one payslip month overlaps the window. */
function payrollInWindow(
  payroll: PayrollSlips | undefined,
  window: { start: string; end: string },
): boolean {
  const first = window.start.slice(0, 7);
  const last = window.end.slice(0, 7);
  return (payroll?.slips ?? []).some(
    (s) => s.month >= first && s.month <= last,
  );
}

/**
 * Refinements a non-rule source (the JEV model) may apply on top of the rules. Only the
 * categorisation of single transactions (keyed by statement index) can change. Anomalies are
 * always taken from `anomalies`, the rule-based result for the same input, never recomputed.
 */
export interface Refinement {
  overrides: ReadonlyMap<number, CategoryResult>;
  anomalies: readonly Anomaly[];
  modelVersion: string;
  modelHash: `0x${string}`;
}

export class RuleBasedExtractor implements FeatureExtractor {
  readonly modelVersion = EXTRACTOR_RULES_VERSION;

  extract(input: ExtractorInput): ExtractedFeatures {
    return this.extractRefined(input);
  }

  /** Same pipeline as `extract`, with optional per-transaction category refinements. */
  extractRefined(
    input: ExtractorInput,
    refinement?: Refinement,
  ): ExtractedFeatures {
    const { statement, qris, payroll, applicant } = input;
    const window = windowOf(applicant.applicationDate);
    const startDay = dayNumber(window.start);

    // 1-2. Clip to the window, then categorize.
    const categorized: CategorizedTx[] = [];
    statement.transactions.forEach((tx, index) => {
      if (tx.date < window.start || tx.date > window.end) return;
      const result =
        refinement?.overrides.get(index) ??
        categorize(tx, {
          holderName: statement.accountHolderName,
          ...(payroll ? { employerName: payroll.employerName } : {}),
        });
      categorized.push({ ...tx, ...result, index });
    });

    // 3-4. Loans leave every feature; they stay only as credit observations.
    const creditObservations = categorized.filter(
      (t) => t.category === "pinjaman",
    );
    const view = categorized.filter((t) => t.category !== "pinjaman");

    const weeklyIn = zeros(WINDOW_WEEKS);
    const weeklyOut = zeros(WINDOW_WEEKS);
    const weeklyIncome = zeros(WINDOW_WEEKS);
    const monthlyIncome = zeros(MONTHS);
    const weeklySalaryIncome = zeros(WINDOW_WEEKS);
    const salaryPayments: number[] = [];
    const monthlyExpense = zeros(MONTHS);
    const activeDays: Set<number>[] = Array.from(
      { length: WINDOW_WEEKS },
      () => new Set<number>(),
    );
    const incomingParties = new Set<string>();
    const salePayers = new Set<string>();
    let gaji = 0;
    let income = 0;
    let incomeConfident = 0;
    let lainnyaIn = 0;
    let businessExpense = 0;
    let otherDebits = 0;
    let confidenceSum = 0;
    let incomingCount = 0;

    for (const tx of view) {
      const offset = dayNumber(tx.date) - startDay;
      const week = Math.floor(offset / 7);
      const month = monthBucket(offset);
      if (
        tx.direction === "in" &&
        (tx.category === "penjualan" || tx.category === "gaji")
      ) {
        activeDays[week]?.add(offset);
      }
      if (tx.direction === "in") {
        weeklyIn[week] = (weeklyIn[week] ?? 0) + tx.amount;
        incomingParties.add(partyKey(tx.counterpartyName));
        confidenceSum += tx.confidence;
        incomingCount += 1;
        if (tx.category === "penjualan" || tx.category === "gaji") {
          income += tx.amount;
          weeklyIncome[week] = (weeklyIncome[week] ?? 0) + tx.amount;
          monthlyIncome[month] = (monthlyIncome[month] ?? 0) + tx.amount;
          if (tx.confidence >= CONFIDENT_MIN) incomeConfident += tx.amount;
          else if (isCashDeposit(tx)) {
            incomeConfident += Math.floor(
              tx.amount * CASH_DEPOSIT_CONFIDENT_FACTOR,
            );
          }
          if (tx.category === "gaji") {
            gaji += tx.amount;
            weeklySalaryIncome[week] =
              (weeklySalaryIncome[week] ?? 0) + tx.amount;
            salaryPayments.push(tx.amount);
          } else salePayers.add(partyKey(tx.counterpartyName));
        } else if (tx.category === "lainnya") {
          lainnyaIn += tx.amount;
        }
      } else {
        weeklyOut[week] = (weeklyOut[week] ?? 0) + tx.amount;
        if (tx.category === "belanja_usaha") {
          businessExpense += tx.amount;
          monthlyExpense[month] = (monthlyExpense[month] ?? 0) + tx.amount;
        } else if (tx.category === "lainnya") {
          otherDebits += tx.amount;
        }
      }
    }

    const negativeMonths = monthlyIncome.filter(
      (m, i) => m - (monthlyExpense[i] ?? 0) < 0,
    ).length;
    const avgIncomingConfidence =
      incomingCount === 0 ? 0 : roundConfidence(confidenceSum / incomingCount);
    const activeDaysPerWeek = activeDays.map((s) => s.size);
    const coverageDays = coverageOf(statement, window);

    const qrisInWindow = (qris?.settlements ?? []).filter(
      (s) => s.date >= window.start && s.date <= window.end,
    );
    const payerCounts = qrisInWindow.flatMap((s) =>
      s.uniquePayers === undefined ? [] : [s.uniquePayers],
    );
    const uniquePayersPerMonth =
      payerCounts.length > 0
        ? median(payerCounts) * X.uniquePayers.dailyMedianToMonthly
        : salePayers.size / MONTHS;

    const anomalies = refinement
      ? [...refinement.anomalies]
      : detectAnomalies({
          statement,
          ...(qris ? { qris } : {}),
          applicant,
          window,
          creditFree: view,
          coverageDays,
          activeDaysPerWeek,
          avgIncomingConfidence,
        });

    const body = {
      modelVersion: refinement?.modelVersion ?? this.modelVersion,
      modelHash: refinement?.modelHash ?? EXTRACTOR_RULES_HASH,
      window,
      observed: {
        weeklyIn,
        weeklyOut,
        activeDaysPerWeek,
        uniqueCounterpartiesIn: [...incomingParties].filter((p) => p !== "")
          .length,
        coverageDays,
        balanceContinuous: !anomalies.some(
          (a) => a.code === "BALANCE_DISCONTINUITY",
        ),
        sourceCount:
          1 +
          (qrisInWindow.length > 0 ? 1 : 0) +
          (payrollInWindow(payroll, window) ? 1 : 0),
        accountAgeMonths:
          statement.accountOpenedAt === undefined
            ? null
            : wholeMonthsBetween(statement.accountOpenedAt, window.end),
      },
      inferred: {
        transactions: view,
        weeklyIncome,
        monthlyIncome,
        weeklySalaryIncome,
        salaryPayments,
        salaryShare: income === 0 ? 0 : gaji / income,
        incomeConfident,
        incomeAll: income + lainnyaIn,
        businessExpense,
        otherDebits,
        negativeMonths,
        avgIncomingConfidence,
        uniquePayersPerMonth,
      },
      anomalies,
      creditObservations,
      needsManualReview: anomalies.some(
        (a) =>
          BLOCKING_SEVERITIES.has(a.severity) || a.code === "LOW_CONFIDENCE",
      ),
    };
    return { ...body, outputHash: hashCanonical(body) };
  }
}
