import { z } from "zod";
import {
  AnomalyCodeSchema,
  AnomalySeveritySchema,
  Hash32,
  hasUniqueCodes,
} from "../features/schemas";
import { WINDOW_WEEKS } from "../features/window";
import { LENDER_APR_BPS, LOAN_MONTHS } from "../lending/params";
import { rupiah } from "../money";
import { REASON_CODES } from "./types";

const unit = z.number().min(0).max(1);
const weekly = z.array(rupiah).length(WINDOW_WEEKS);

export const IcsAnomalySchema = z.object({
  code: AnomalyCodeSchema,
  severity: AnomalySeveritySchema,
});

/**
 * Strict on purpose: scoring may only read these aggregates, so an unknown key (for instance a
 * credit field) is rejected instead of silently dropped.
 */
export const IcsInputSchema = z
  .object({
    weeklyIncome: weekly,
    monthlyIncome: z.array(rupiah).length(3),
    weeklySalaryIncome: weekly,
    salaryPayments: z.array(rupiah.positive()),
    salaryShare: unit,
    incomeConfident: rupiah,
    incomeAll: rupiah,
    businessExpense: rupiah,
    otherDebits: rupiah,
    negativeMonths: z.number().int().min(0).max(3),
    avgIncomingConfidence: unit,
    uniquePayersPerMonth: z.number().min(0).finite(),
    activeDaysPerWeek: z
      .array(z.number().int().min(0).max(7))
      .length(WINDOW_WEEKS),
    sourceCount: z.number().int().min(1).max(3),
    accountAgeMonths: z.number().int().nonnegative().nullable(),
    anomalies: z
      .array(IcsAnomalySchema)
      .refine(hasUniqueCodes, "duplicate anomaly code"),
    extractorVersion: z.string().min(1),
    extractorHash: Hash32,
  })
  .strict();

const subscore = z.number().min(0).max(100);
const apr = z.number().int().min(LENDER_APR_BPS.min).max(LENDER_APR_BPS.max);

export const IcsResultSchema = z.object({
  score: z.number().int().min(0).max(100),
  subscores: z.object({
    stability: subscore,
    trend: subscore,
    cashflow: subscore,
    evidence: subscore,
  }),
  grade: z.enum(["A", "B", "C", "D"]),
  recommendation: z.enum([
    "approve",
    "approve_with_second_source",
    "joint_liability_or_resurvey",
    "reject",
  ]),
  limit: rupiah.refine((v) => v % 100_000 === 0, "not a multiple of Rp100.000"),
  recommendedMonths: z
    .number()
    .int()
    .refine(
      (v) => v === 0 || (v >= LOAN_MONTHS.min && v <= LOAN_MONTHS.max),
      "not 0 or a term from 3 to 36 months",
    ),
  confidenceBand: z.object({
    lower: rupiah,
    upper: rupiah,
    label: z.enum(["tinggi", "sedang", "rendah"]),
  }),
  needsManualReview: z.boolean(),
  reasons: z.array(
    z.object({
      code: z.enum(REASON_CODES),
      params: z.record(z.string(), z.union([z.string(), z.number()])),
      message: z.string().min(1),
    }),
  ),
  rulesVersion: z.string().min(1),
  versions: z.object({
    rules: z.string().min(1),
    rulesHash: Hash32,
    extractor: z.string().min(1),
    extractorHash: Hash32,
  }),
  aprBpsByGrade: z.object({ A: apr, B: apr, C: apr }),
});
