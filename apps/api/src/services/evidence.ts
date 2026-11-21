import {
  addDays,
  type BankStatement,
  type PayrollSlips,
  type QrisSettlements,
} from "@lokartha/shared";
import { MONTHLY_PROOF_MONTHS, priorMonths } from "./months";

/** The stored data of one verified proof. */
export interface Evidence<T> {
  /** `YYYY-MM` for a per-month proof, null for one covering the whole period. */
  month: string | null;
  /** When the source signed the proof, in epoch seconds. */
  timestampS: number;
  data: T;
}

export type VerifiedBankPayload = Evidence<BankStatement>;
export type VerifiedQrisPayload = Evidence<QrisSettlements>;
export type VerifiedPayrollPayload = Evidence<PayrollSlips>;

/** The proofs do not add up to one usable period. */
export const INCOMPLETE = "INCOMPLETE";
export type Incomplete = typeof INCOMPLETE;

/** The last of equally dated proofs wins, so callers pass them oldest first. */
function newest<T>(proofs: Evidence<T>[]): Evidence<T> | undefined {
  return proofs.reduce<Evidence<T> | undefined>(
    (best, proof) =>
      best === undefined || proof.timestampS >= best.timestampS ? proof : best,
    undefined,
  );
}

function nextMonth(month: string): string {
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5, 7));
  const index = year * 12 + number;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

function monthStart(month: string): string {
  return `${month}-01`;
}

function monthEnd(month: string): string {
  return addDays(monthStart(nextMonth(month)), -1);
}

/** The newest proof of each month, oldest month first. */
function newestPerMonth<T>(proofs: Evidence<T>[]): Evidence<T>[] {
  const byMonth = new Map<string, Evidence<T>>();
  for (const proof of proofs) {
    if (proof.month === null) continue;
    const best = byMonth.get(proof.month);
    if (best === undefined || proof.timestampS >= best.timestampS) {
      byMonth.set(proof.month, proof);
    }
  }
  return [...byMonth.values()].sort((a, b) =>
    (a.month ?? "") < (b.month ?? "") ? -1 : 1,
  );
}

/**
 * The per-month proofs are exactly the calendar months a monthly proof may
 * cover: the three before the application month. The last of them is the month
 * before the application, so the merged period is recent by construction.
 */
function coversPriorMonths(months: string[], applicationDate: string): boolean {
  const expected = priorMonths(applicationDate, MONTHLY_PROOF_MONTHS).reverse();
  return (
    months.length === expected.length &&
    months.every((month, i) => month === expected[i])
  );
}

function lastBalance(statement: BankStatement): number {
  return (
    statement.transactions.at(-1)?.balanceAfter ?? statement.openingBalance
  );
}

/**
 * One bank statement from the stored proofs of an application: the newest
 * full-period proof, else the per-month proofs merged. A merge needs
 * exactly the three calendar months before the application month, of one
 * account, each covering its whole month, with the balance carried from one
 * month to the next.
 */
export function assembleBankStatement(
  proofs: VerifiedBankPayload[],
  applicationDate: string,
): BankStatement | Incomplete {
  const fullPeriod = newest(proofs.filter((p) => p.month === null));
  if (fullPeriod) return fullPeriod.data;

  const months = newestPerMonth(proofs);
  const [first] = months;
  const last = months.at(-1);
  if (first === undefined || last === undefined) return INCOMPLETE;
  if (
    !coversPriorMonths(
      months.map((p) => p.month as string),
      applicationDate,
    )
  ) {
    return INCOMPLETE;
  }
  for (const [i, proof] of months.entries()) {
    const month = proof.month as string;
    const statement = proof.data;
    if (
      statement.periodStart !== monthStart(month) ||
      statement.periodEnd !== monthEnd(month) ||
      statement.accountFingerprint !== first.data.accountFingerprint
    ) {
      return INCOMPLETE;
    }
    const previous = months[i - 1];
    if (previous && statement.openingBalance !== lastBalance(previous.data)) {
      return INCOMPLETE;
    }
  }
  return {
    ...last.data,
    ...(first.data.accountOpenedAt === undefined
      ? {}
      : { accountOpenedAt: first.data.accountOpenedAt }),
    periodStart: first.data.periodStart,
    periodEnd: last.data.periodEnd,
    openingBalance: first.data.openingBalance,
    transactions: months.flatMap((p) => p.data.transactions),
  };
}

/**
 * QRIS settlements from the stored proofs, assembled like a bank statement
 * but with no balance to chain, and one merchant across the months. QRIS is optional: no proof is `undefined`,
 * and proofs that do not add up are `INCOMPLETE`.
 */
export function assembleQris(
  proofs: VerifiedQrisPayload[],
  applicationDate: string,
): QrisSettlements | Incomplete | undefined {
  if (proofs.length === 0) return undefined;
  const fullPeriod = newest(proofs.filter((p) => p.month === null));
  if (fullPeriod) return fullPeriod.data;

  const months = newestPerMonth(proofs);
  const last = months.at(-1);
  if (last === undefined) return INCOMPLETE;
  if (
    !coversPriorMonths(
      months.map((p) => p.month as string),
      applicationDate,
    )
  ) {
    return INCOMPLETE;
  }
  const sameMerchant = months.every(
    (p) => p.data.merchantName === last.data.merchantName,
  );
  if (!sameMerchant) return INCOMPLETE;
  const insideOwnMonth = months.every((p) =>
    p.data.settlements.every((s) => s.date.startsWith(`${p.month}-`)),
  );
  if (!insideOwnMonth) return INCOMPLETE;
  return {
    ...last.data,
    settlements: months.flatMap((p) => p.data.settlements),
  };
}

/** The newest payroll proof, or undefined when there is none. */
export function newestPayroll(
  proofs: VerifiedPayrollPayload[],
): PayrollSlips | undefined {
  return newest(proofs)?.data;
}
