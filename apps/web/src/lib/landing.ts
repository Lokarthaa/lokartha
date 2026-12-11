/**
 * What the landing page and the sign-in screen compute from the system's own
 * configuration and from what the visitor types (docs/DESIGN.md 17). Nothing
 * here is an example or a made-up number.
 */
import {
  BPS,
  buildSchedule,
  DIRECT_RULES,
  LATE_FEE_CAP_BPS,
  LATE_FEE_PER_DAY_BPS,
} from "@lokartha/shared";
import type { Bahasa } from "./bahasa";
import {
  AMOUNT,
  MIN_CONTRIBUTION,
  RATES,
  simulateLoan,
  TENOR_DAYS,
  WEEKS,
} from "./direct";

/** Days a request has to fill before the money goes back (the server's FUNDING_DAYS). */
export const FUNDING_DAYS = 7;
/** Days past due after which a loan is marked as not repaid (the server's rule). */
export const DEFAULT_DAYS = 90;
/** Months of QRIS use a business needs. */
export const QRIS_MONTHS = DIRECT_RULES.qrisMonths;
export { AMOUNT, MIN_CONTRIBUTION, TENOR_DAYS, WEEKS };

/** A term typed as a number and a unit; any length from the shortest allowed. */
export type Satuan = "hari" | "minggu" | "bulan";
export const SATUAN: Satuan[] = ["hari", "minggu", "bulan"];
export const HARI_PER: Record<Satuan, number> = {
  hari: 1,
  minggu: 7,
  bulan: 30,
};
export const NAMA_SATUAN: Record<Satuan, { id: string; en: string }> = {
  hari: { id: "hari", en: "days" },
  minggu: { id: "minggu", en: "weeks" },
  bulan: { id: "bulan", en: "months" },
};
/** The term the calculator starts at. */
export const LAMA_AWAL = { angka: 8, satuan: "minggu" as Satuan };

export const tenorInRange = (days: number): boolean =>
  Number.isInteger(days) && days >= TENOR_DAYS.min && days <= TENOR_DAYS.max;

/** A number of days in the largest unit that divides it: 60 → 2 months. */
export function lamaDari(days: number): { angka: number; satuan: Satuan } {
  if (days % 30 === 0) return { angka: days / 30, satuan: "bulan" };
  if (days % 7 === 0) return { angka: days / 7, satuan: "minggu" };
  return { angka: days, satuan: "hari" };
}

/** "8 minggu", "2 months", "45 hari". */
export function tulisLama(days: number, b: Bahasa): string {
  const { angka, satuan } = lamaDari(days);
  const nama = NAMA_SATUAN[satuan][b];
  return `${angka} ${b === "en" && angka === 1 ? nama.replace(/s$/, "") : nama}`;
}

/** What the daily late fee and its cap are, as the system states them. */
export const LATE_FEE = {
  perDayBps: LATE_FEE_PER_DAY_BPS,
  capBps: LATE_FEE_CAP_BPS,
};

export interface HeroQuote {
  rows: Array<{
    seq: number;
    dueDate: string;
    principal: number;
    interest: number;
    paid: number;
    status: "due";
  }>;
  weekly: number;
  total: number;
  /** What the loan costs on top of the amount. */
  cost: number;
  /** The fee for one day late on the first installment. */
  feePerDay: number;
  /** The most the late fee can reach: its share of the loan. */
  feeMax: number;
}

export const amountInRange = (amount: number): boolean =>
  amount >= AMOUNT.min && amount <= AMOUNT.max;

/**
 * The visitor's estimate. It uses the highest rate so that nothing is
 * promised; the real rate comes after the business check. Null outside the
 * allowed amounts.
 */
export function heroQuote(
  amount: number,
  weeks: number,
  today: string,
  /**
   * A term in days and the days between installments, when not whole weeks
   * paid weekly; `aprBps` prices it at a rate other than the highest.
   */
  plan?: { tenorDays: number; everyDays: number; aprBps?: number },
): HeroQuote | null {
  if (!amountInRange(amount)) return null;
  const tenorDays = plan?.tenorDays ?? weeks * 7;
  const everyDays = plan?.everyDays ?? 7;
  const schedule = buildSchedule({
    principal: amount,
    aprBps: plan?.aprBps ?? RATES.worst,
    tenorDays,
    repayment: "weekly",
    everyDays,
    startDate: today,
  });
  const sim = simulateLoan({
    amount,
    weeks,
    grade: "C",
    lateDays: 1,
    startDate: today,
    tenorDays,
    everyDays,
  });
  return {
    rows: schedule.map((row) => ({
      seq: row.seq,
      dueDate: row.dueDate,
      principal: row.principal,
      interest: row.interest,
      paid: 0,
      status: "due" as const,
    })),
    weekly: sim.weekly,
    total: sim.total,
    cost: sim.cost,
    feePerDay: sim.lateFee,
    feeMax: Math.floor((amount * LATE_FEE_CAP_BPS) / BPS),
  };
}

/** The amount and length the visitor typed on the landing, carried to sign-in. */
export function applyHref(amount: number, tenorDays: number): string {
  if (!amountInRange(amount) || !tenorInRange(tenorDays)) return "/ajukan";
  return `/ajukan?jumlah=${amount}&hari=${tenorDays}`;
}

/**
 * Reads them back from an address; null unless both are within the allowed
 * range. An older link carries weeks instead of days.
 */
export function readCarried(
  search: string,
): { amount: number; tenorDays: number } | null {
  const params = new URLSearchParams(search);
  const amount = Number(params.get("jumlah"));
  const tenorDays = params.has("hari")
    ? Number(params.get("hari"))
    : Number(params.get("minggu")) * 7;
  if (!Number.isInteger(amount) || !amountInRange(amount)) return null;
  if (!tenorInRange(tenorDays)) return null;
  return { amount, tenorDays };
}
