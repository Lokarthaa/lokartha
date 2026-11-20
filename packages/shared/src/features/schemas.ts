import { z } from "zod";
import { BankTransaction } from "../evidence";
import { isoDate, rupiah } from "../money";
import { WINDOW_DAYS, WINDOW_WEEKS } from "./window";

/** A `0x`-prefixed 32 byte hash in lowercase hex. */
export const Hash32 = z.custom<`0x${string}`>(
  (v) => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v),
  "expected a 0x-prefixed 32 byte hex hash",
);

export const ANOMALY_CODES = [
  "ACCOUNT_NAME_MISMATCH",
  "ACCOUNT_REUSED",
  "CIRCULAR_TRANSFER",
  "PRE_APPLICATION_SPIKE",
  "PERIOD_GAP",
  "BALANCE_DISCONTINUITY",
  "QRIS_MISMATCH",
  "LOW_CONFIDENCE",
] as const;
export const AnomalyCodeSchema = z.enum(ANOMALY_CODES);
export const AnomalySeveritySchema = z.enum(["blocking", "high", "medium"]);

export const CategorySchema = z.enum([
  "penjualan",
  "transfer_pribadi",
  "gaji",
  "belanja_usaha",
  "tarik_tunai",
  "pinjaman",
  "lainnya",
]);

const unit = z.number().min(0).max(1);
const weekly = z.array(rupiah).length(WINDOW_WEEKS);

export const CategorizedTxSchema = BankTransaction.extend({
  category: CategorySchema,
  confidence: unit,
  reason: z.string(),
  index: z.number().int().nonnegative(),
});

export const AnomalySchema = z.object({
  code: AnomalyCodeSchema,
  severity: AnomalySeveritySchema,
  evidence: z.record(z.string(), z.union([z.string(), z.number()])),
});

/** Anomaly codes must be unique within one list. */
export function hasUniqueCodes(items: readonly { code: string }[]): boolean {
  return new Set(items.map((a) => a.code)).size === items.length;
}

export const ExtractedFeaturesSchema = z.object({
  modelVersion: z.string().min(1),
  modelHash: Hash32,
  window: z.object({ start: isoDate, end: isoDate }),
  observed: z.object({
    weeklyIn: weekly,
    weeklyOut: weekly,
    activeDaysPerWeek: z
      .array(z.number().int().min(0).max(7))
      .length(WINDOW_WEEKS),
    uniqueCounterpartiesIn: z.number().int().nonnegative(),
    coverageDays: z.number().int().min(0).max(WINDOW_DAYS),
    balanceContinuous: z.boolean(),
    sourceCount: z.number().int().min(1).max(3),
    accountAgeMonths: z.number().int().nonnegative().nullable(),
  }),
  inferred: z.object({
    transactions: z.array(CategorizedTxSchema),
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
  }),
  anomalies: z
    .array(AnomalySchema)
    .refine(hasUniqueCodes, "duplicate anomaly code"),
  creditObservations: z.array(CategorizedTxSchema),
  needsManualReview: z.boolean(),
  outputHash: Hash32,
});
