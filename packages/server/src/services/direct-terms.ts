/**
 * The terms of a level 1 cash-flow loan, in whole months at a rate the first
 * lender sets. Pure functions: the schedule, and what lenders are owed, are
 * computed with the bit-identical port of the contract's `LoanMath`, so the
 * database and `DirectLoanBook` owe the same amount to the Rupiah.
 */
import {
  addDays,
  DAYS_PER_MONTH,
  installmentSchedule,
  LENDER_APR_BPS,
  LOAN_MONTHS,
  PLATFORM_FEE_BPS,
  toUnits,
} from "@lokartha/shared";

/** MockIDRX units in one Rupiah. */
const RUPIAH = 100n;

/** One installment, in whole Rupiah. */
export interface ScheduleItem {
  seq: number;
  dueDate: string;
  principal: number;
  interest: number;
}

/**
 * The term of a cash-flow loan in months: its days over 30 for a loan paid
 * every 30 days. Null for an invoice and for an older loan of another shape.
 */
export function monthsOf(loan: {
  product: string;
  tenorDays: number;
  installmentDays: number;
}): number | null {
  if (loan.product !== "cashflow" || loan.installmentDays !== DAYS_PER_MONTH) {
    return null;
  }
  const months = loan.tenorDays / DAYS_PER_MONTH;
  return Number.isInteger(months) &&
    months >= LOAN_MONTHS.min &&
    months <= LOAN_MONTHS.max
    ? months
    : null;
}

/**
 * Equal monthly installments of the contract's annuity, due 30 days apart from
 * `startDate`. Every row is whole Rupiah and the rows add up to the book's
 * `totalDue`: interest is the contract's own split, rounded down to the
 * Rupiah cumulatively so no Rupiah is lost or made up.
 */
export function monthlySchedule(
  principal: number,
  aprBps: number,
  months: number,
  startDate: string,
): ScheduleItem[] {
  const rows = installmentSchedule(toUnits(principal), aprBps, months, 0);
  let interestUnits = 0n;
  let interestRupiah = 0n;
  return rows.map((row) => {
    interestUnits += row.interestPart;
    const cumulative = interestUnits / RUPIAH;
    const interest = Number(cumulative - interestRupiah);
    interestRupiah = cumulative;
    return {
      seq: row.month,
      dueDate: addDays(startDate, row.month * DAYS_PER_MONTH),
      principal: Number(row.installment / RUPIAH) - interest,
      interest,
    };
  });
}

/**
 * The schedule a loan has, or would have, from `startDate`. While no lender
 * has set the rate it is the schedule at the highest rate one may set: the most
 * the borrower can owe. Empty when there is nothing to schedule.
 */
export function quoteSchedule(
  principal: number,
  months: number | null,
  startDate: string,
  aprBps: number | null,
): ScheduleItem[] {
  if (months === null || principal <= 0) return [];
  return monthlySchedule(
    principal,
    aprBps ?? LENDER_APR_BPS.max,
    months,
    startDate,
  );
}

/**
 * Everything lenders are owed on the schedule: `DirectLoanBook.lendersDue`.
 * The platform's part of the interest is rounded to the nearest unit there;
 * lenders get the rest, here rounded down to the Rupiah so a loan never promises
 * more than the book pays.
 */
export function lendersDueRupiah(
  principal: number,
  interest: number,
  aprBps: number,
): number {
  const interestUnits = BigInt(interest) * RUPIAH;
  const platform = Math.min(
    Number(
      (interestUnits * BigInt(PLATFORM_FEE_BPS) + BigInt(aprBps) / 2n) /
        BigInt(aprBps),
    ),
    Number(interestUnits),
  );
  const due =
    (BigInt(principal) + BigInt(interest)) * RUPIAH - BigInt(platform);
  return Number(due / RUPIAH);
}
