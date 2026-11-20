import {
  BELANJA_KEYWORDS,
  EWALLET_TOPUP_KEYWORDS,
  GAJI_KEYWORDS,
  MOCK_LENDERS,
  MOCK_SUPPLIERS,
  PINJAMAN_CREDIT_KEYWORDS,
  PINJAMAN_DEBIT_KEYWORDS,
  QRIS_AGGREGATORS,
  QRIS_KEYWORDS,
  SETOR_TUNAI_KEYWORDS,
  TARIK_TUNAI_KEYWORDS,
} from "./lists";
import { WINDOW_DAYS, WINDOW_WEEKS } from "./window";

/**
 * Rule-based extractor rules, version 1. Every threshold, window size, category confidence and
 * keyword list that decides what the extractor reports lives here, so the hash below covers them.
 * Change anything: bump `EXTRACTOR_RULES_VERSION` and refresh `EXTRACTOR_RULES_HASH`.
 */
export const EXTRACTOR_RULES_V1 = {
  window: {
    days: WINDOW_DAYS,
    weeks: WINDOW_WEEKS,
    months: 3,
    monthDays: 30,
  },
  /** An incoming credit at or above this confidence counts toward the confident income base. */
  confidentMin: 0.8,
  /** Largest credit that is assumed to be a sale when nothing else matches. */
  smallCreditMax: 2_000_000,
  /** Share of a cash deposit (setor tunai) that counts toward the confident income base. */
  cashDepositConfidentFactor: 0.5,
  categoryConfidence: {
    pinjaman: 0.95,
    gaji: 0.95,
    tarikTunai: 0.95,
    transferPribadi: 0.9,
    qris: 0.95,
    setorTunai: 0.7,
    kreditKecil: 0.8,
    belanjaUsaha: 0.85,
    lainnya: 0.5,
  },
  anomalies: {
    circular: { minAmount: 1_000_000, maxDays: 7, maxDiff: 0.05, minPairs: 2 },
    spike: { factor: 1.5, recentDays: 30, priorPeriods: 2 },
    gap: { minSilenceDays: 7, minMedianActiveDays: 4 },
    qrisMaxDiff: 0.1,
    lowConfidenceBelow: 0.8,
  },
  uniquePayers: {
    /** Unique QRIS payers per month is estimated as the median settlement day times this. */
    dailyMedianToMonthly: 4,
  },
  lists: {
    belanjaKeywords: BELANJA_KEYWORDS,
    ewalletTopupKeywords: EWALLET_TOPUP_KEYWORDS,
    gajiKeywords: GAJI_KEYWORDS,
    mockLenders: MOCK_LENDERS,
    mockSuppliers: MOCK_SUPPLIERS,
    pinjamanCreditKeywords: PINJAMAN_CREDIT_KEYWORDS,
    pinjamanDebitKeywords: PINJAMAN_DEBIT_KEYWORDS,
    qrisAggregators: QRIS_AGGREGATORS,
    qrisKeywords: QRIS_KEYWORDS,
    setorTunaiKeywords: SETOR_TUNAI_KEYWORDS,
    tarikTunaiKeywords: TARIK_TUNAI_KEYWORDS,
  },
} as const;

export const EXTRACTOR_RULES_VERSION = "rules-1.1.0";

export const EXTRACTOR_RULES_HASH: `0x${string}` =
  "0x2197810749f73313ecd860e774b0b3db4a9e311a63345c7f81ccb6972754766f";
