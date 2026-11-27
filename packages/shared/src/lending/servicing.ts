/**
 * What happens while a loan is repaid: the platform's part of the interest and
 * the fee for paying late. Whole Rupiah throughout.
 */
import { BPS } from "./params";

/** The platform's part of the borrower's rate, per year (PRD v3 §5.2). */
export const PLATFORM_FEE_BPS = 150;
/** PRD v3 §7: 0,1% a day of the late amount, at most 5% of the loan. */
export const LATE_FEE_PER_DAY_BPS = 10;
export const LATE_FEE_CAP_BPS = 500;

const DAY_MS = 86_400_000;

/** The platform's part of the interest: its share of the rate. */
export function platformShare(interest: number, aprBps: number): number {
  return aprBps > 0 ? Math.round((interest * PLATFORM_FEE_BPS) / aprBps) : 0;
}

/** Everything lenders are owed on a schedule: they are paid before the platform. */
export function lenderDue(
  principal: number,
  interest: number,
  aprBps: number,
): number {
  return principal + interest - platformShare(interest, aprBps);
}

const nextDay = (date: string): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

export interface LateFee {
  /** Charged so far. */
  accrued: number;
  paid: number;
  owed: number;
}

/**
 * Replays a loan day by day. Each day charges the fee on installments past their
 * due date, then applies that day's payments: to the fee first, then to the
 * oldest installments. The same rule is used when a payment is taken, so the
 * history alone says what is owed.
 */
export function lateFee(input: {
  principal: number;
  /** Oldest first. */
  installments: ReadonlyArray<{ dueDate: string; amount: number }>;
  /** Oldest first, each on its calendar date. */
  payments: ReadonlyArray<{ date: string; amount: number }>;
  today: string;
}): LateFee {
  const first = input.installments[0]?.dueDate;
  if (first === undefined) return { accrued: 0, paid: 0, owed: 0 };
  const cap = Math.floor((input.principal * LATE_FEE_CAP_BPS) / BPS);
  const unpaid = input.installments.map((row) => row.amount);
  // Late Rupiah times days times the daily rate, kept whole until read.
  let units = 0;
  let paid = 0;
  const accrued = () => Math.min(Math.floor(units / BPS), cap);
  const apply = (amount: number) => {
    const toFee = Math.min(amount, accrued() - paid);
    paid += toFee;
    let left = amount - toFee;
    for (let i = 0; i < unpaid.length && left > 0; i += 1) {
      const part = Math.min(left, unpaid[i] ?? 0);
      unpaid[i] = (unpaid[i] ?? 0) - part;
      left -= part;
    }
  };

  for (const row of input.payments) {
    if (row.date <= first) apply(row.amount);
  }
  for (let day = nextDay(first); day <= input.today; day = nextDay(day)) {
    for (const [i, row] of input.installments.entries()) {
      if (row.dueDate < day) units += (unpaid[i] ?? 0) * LATE_FEE_PER_DAY_BPS;
    }
    for (const row of input.payments) {
      if (row.date === day) apply(row.amount);
    }
  }
  return { accrued: accrued(), paid, owed: accrued() - paid };
}
