/**
 * What the landing page and the sign-in screen compute from the system's own
 * configuration and from what the visitor types (docs/DESIGN.md 17). Nothing
 * here is an example or a made-up number.
 */
import {
  BPS,
  DAYS_PER_MONTH,
  DIRECT_RULES,
  LATE_FEE_CAP_BPS,
  LATE_FEE_PER_DAY_BPS,
} from "@lokartha/shared";
import type { Bahasa } from "./bahasa";
import {
  AMOUNT,
  MIN_CONTRIBUTION,
  MONTHS,
  planSchedule,
  RATES,
  simulateLoan,
} from "./direct";

/** Days a request has to fill before the money goes back (the server's FUNDING_DAYS). */
export const FUNDING_DAYS = 7;
/** Days past due after which a loan is marked as not repaid (the server's rule). */
export const DEFAULT_DAYS = 90;
/** Months of QRIS use a business needs. */
export const QRIS_MONTHS = DIRECT_RULES.qrisMonths;
export { AMOUNT, MIN_CONTRIBUTION, MONTHS };

/** Ready-made terms on the form and the calculator, in months. */
export const PILIHAN_BULAN = [3, 6, 12, 24] as const;
/** The term the calculator starts at. */
export const BULAN_AWAL = 6;

export const bulanOk = (months: number): boolean =>
  Number.isInteger(months) && months >= MONTHS.min && months <= MONTHS.max;

/** "3 bulan", "1 month". */
export function tulisBulan(months: number, b: Bahasa): string {
  return b === "id"
    ? `${months} bulan`
    : `${months} month${months === 1 ? "" : "s"}`;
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
  monthly: number;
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
 * The visitor's estimate, paid monthly. Without a rate it uses the highest, so
 * that nothing is promised; the real one comes from the lenders. Null outside
 * the allowed amounts and terms.
 */
export function heroQuote(
  amount: number,
  months: number,
  today: string,
  aprBps: number = RATES.worst,
): HeroQuote | null {
  if (!amountInRange(amount) || !bulanOk(months)) return null;
  const schedule = planSchedule({
    principal: amount,
    aprBps,
    tenorDays: months * DAYS_PER_MONTH,
    everyDays: DAYS_PER_MONTH,
    startDate: today,
  });
  const sim = simulateLoan({
    amount,
    months,
    aprBps,
    lateDays: 1,
    startDate: today,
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
    monthly: sim.monthly,
    total: sim.total,
    cost: sim.cost,
    feePerDay: sim.lateFee,
    feeMax: Math.floor((amount * LATE_FEE_CAP_BPS) / BPS),
  };
}

/** The amount and months the visitor typed on the landing, carried to sign-in. */
export function applyHref(amount: number, months: number): string {
  if (!amountInRange(amount) || !bulanOk(months)) return "/ajukan";
  return `/ajukan?jumlah=${amount}&bulan=${months}`;
}

/** Reads them back from an address; null unless both are within the allowed range. */
export function readCarried(
  search: string,
): { amount: number; months: number } | null {
  const params = new URLSearchParams(search);
  const amount = Number(params.get("jumlah"));
  const months = Number(params.get("bulan"));
  if (!Number.isInteger(amount) || !amountInRange(amount)) return null;
  if (!bulanOk(months)) return null;
  return { amount, months };
}
