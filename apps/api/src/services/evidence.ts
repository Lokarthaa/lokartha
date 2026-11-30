import {
  addDays,
  type BankStatement,
  daysBetween,
  type PayrollSlips,
  type QrisSettlements,
} from "@lokartha/shared";
import type { VerifierKind } from "../db/schema";
import { MONTHLY_PROOF_MONTHS, priorMonths } from "./months";

/** The stored data of one verified proof. */
export interface Evidence<T> {
  /** `YYYY-MM` for a per-month proof, null for one covering the whole period. */
  month: string | null;
  /** When the source signed the proof, in epoch seconds. */
  timestampS: number;
  /** The proof's claim identifier: the attestation names the proofs it covers by it. */
  claimIdentifier: string;
  /** Which verifier accepted the proof; an attestation is only as strong as the weakest proof behind it. */
  verifierKind: VerifierKind;
  data: T;
}

export type VerifiedBankPayload = Evidence<BankStatement>;
export type VerifiedQrisPayload = Evidence<QrisSettlements>;
export type VerifiedPayrollPayload = Evidence<PayrollSlips>;

/** An assembled source and the proofs it was built from. */
export interface Assembled<T> {
  data: T;
  used: Evidence<T>[];
}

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

/** A merged monthly set must span at least this many days, the extractor's window. */
const MIN_MERGED_DAYS = 91;

/**
 * The per-month proofs are consecutive calendar months, all among the
 * `MONTHLY_PROOF_MONTHS` before the application month, ending with the month
 * right before it, so the merged period is recent by construction.
 */
function coversPriorMonths(months: string[], applicationDate: string): boolean {
  const allowed = priorMonths(applicationDate, MONTHLY_PROOF_MONTHS);
  const [nearest] = allowed;
  return (
    months.at(-1) === nearest &&
    months.every(
      (month, i) =>
        allowed.includes(month) &&
        (i === 0 || month === nextMonth(months[i - 1] as string)),
    )
  );
}

/** Whether the months, first start to last end inclusive, make at least 91 days. */
function spansEnoughDays(firstMonth: string, lastMonth: string): boolean {
  return (
    daysBetween(monthStart(firstMonth), monthEnd(lastMonth)) + 1 >=
    MIN_MERGED_DAYS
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
 * consecutive calendar months ending with the month before the application
 * month (at most four back), spanning at least 91 days, of one account, each
 * covering its whole month, with the balance carried from one month to the
 * next.
 */
export function assembleBankStatement(
  proofs: VerifiedBankPayload[],
  applicationDate: string,
): Assembled<BankStatement> | Incomplete {
  const fullPeriod = newest(proofs.filter((p) => p.month === null));
  if (fullPeriod) return { data: fullPeriod.data, used: [fullPeriod] };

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
  if (!spansEnoughDays(first.month as string, last.month as string)) {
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
    data: {
      ...last.data,
      ...(first.data.accountOpenedAt === undefined
        ? {}
        : { accountOpenedAt: first.data.accountOpenedAt }),
      periodStart: first.data.periodStart,
      periodEnd: last.data.periodEnd,
      openingBalance: first.data.openingBalance,
      transactions: months.flatMap((p) => p.data.transactions),
    },
    used: months,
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
): Assembled<QrisSettlements> | Incomplete | undefined {
  if (proofs.length === 0) return undefined;
  const fullPeriod = newest(proofs.filter((p) => p.month === null));
  if (fullPeriod) return { data: fullPeriod.data, used: [fullPeriod] };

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
  const [first] = months;
  if (
    first === undefined ||
    !spansEnoughDays(first.month as string, last.month as string)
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
    data: {
      ...last.data,
      settlements: months.flatMap((p) => p.data.settlements),
    },
    used: months,
  };
}

/** The newest payroll proof, or undefined when there is none. */
export function newestPayroll(
  proofs: VerifiedPayrollPayload[],
): Assembled<PayrollSlips> | undefined {
  const proof = newest(proofs);
  return proof ? { data: proof.data, used: [proof] } : undefined;
}
