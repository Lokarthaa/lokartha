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
import { AMOUNT, MIN_CONTRIBUTION, RATES, simulateLoan, WEEKS } from "./direct";

/** Days a request has to fill before the money goes back (the server's FUNDING_DAYS). */
export const FUNDING_DAYS = 7;
/** Days past due after which a loan is marked as not repaid (the server's rule). */
export const DEFAULT_DAYS = 90;
/** Months of QRIS use a business needs. */
export const QRIS_MONTHS = DIRECT_RULES.qrisMonths;
export { AMOUNT, MIN_CONTRIBUTION, WEEKS };

/** The lengths the visitor can pick: every second week inside the allowed range. */
export const WEEK_CHOICES: number[] = Array.from(
  { length: Math.floor((WEEKS.max - WEEKS.min) / 2) + 1 },
  (_, i) => WEEKS.min + i * 2,
);
/** The pick that starts selected: the one closest to the middle of the range. */
export const WEEKS_START =
  WEEK_CHOICES[Math.floor(WEEK_CHOICES.length / 2)] ?? WEEKS.min;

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
  /** A term in days and the days between installments, when not whole weeks paid weekly. */
  plan?: { tenorDays: number; everyDays: number },
): HeroQuote | null {
  if (!amountInRange(amount)) return null;
  const tenorDays = plan?.tenorDays ?? weeks * 7;
  const everyDays = plan?.everyDays ?? 7;
  const schedule = buildSchedule({
    principal: amount,
    aprBps: RATES.worst,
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
export function applyHref(amount: number, weeks: number): string {
  if (!amountInRange(amount)) return "/beranda";
  return `/beranda?jumlah=${amount}&minggu=${weeks}`;
}

/** Reads them back from an address; null unless both are within the allowed range. */
export function readCarried(
  search: string,
): { amount: number; weeks: number } | null {
  const params = new URLSearchParams(search);
  const amount = Number(params.get("jumlah"));
  const weeks = Number(params.get("minggu"));
  if (!Number.isInteger(amount) || !amountInRange(amount)) return null;
  if (!WEEK_CHOICES.includes(weeks)) return null;
  return { amount, weeks };
}
