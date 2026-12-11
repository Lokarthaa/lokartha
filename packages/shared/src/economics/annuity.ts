/**
 * Bigint port of `contracts/src/libraries/LoanMath.sol` and the repayment split of
 * `KoperasiPool._repay` / `KoperasiPool.restructure`. Results must stay bit-identical to the
 * contract, so nothing here uses floating point. Contract reverts become `RangeError`.
 */

import { DAYS_PER_MONTH, LENDER_APR_BPS, LOAN_MONTHS } from "../lending/params";

const WAD = 10n ** 18n;
/** `BPS * 12`: converts an APR in bps to a monthly rate. */
const BPS_TIMES_MONTHS_PER_YEAR = 120_000n;
/** Installments round up to whole Rupiah (100 token units). */
const RUPIAH = 100n;
const MAX_UINT8 = 255;
const SECONDS_PER_DAY = 86_400n;
const SECONDS_PER_MONTH = BigInt(DAYS_PER_MONTH) * SECONDS_PER_DAY;

export type Rounding = "floor" | "ceil";

/** `floor` or `ceil` of `a * b / denominator` over arbitrary-precision integers (OpenZeppelin `Math.mulDiv`). */
export function mulDiv(
  a: bigint,
  b: bigint,
  denominator: bigint,
  rounding: Rounding = "floor",
): bigint {
  if (denominator === 0n) {
    throw new RangeError("mulDiv: division by zero");
  }
  if (a < 0n || b < 0n || denominator < 0n) {
    throw new RangeError("mulDiv: operands must be non-negative");
  }
  const product = a * b;
  const quotient = product / denominator;
  return rounding === "ceil" && product % denominator !== 0n
    ? quotient + 1n
    : quotient;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return mulDiv(a, 1n, b, "ceil");
}

function roundUpToRupiah(units: bigint): bigint {
  return ceilDiv(units, RUPIAH) * RUPIAH;
}

function assertTermMonths(termMonths: number): void {
  if (
    !Number.isInteger(termMonths) ||
    termMonths < LOAN_MONTHS.min ||
    termMonths > LOAN_MONTHS.max
  ) {
    throw new RangeError(
      `termMonths must be an integer from ${LOAN_MONTHS.min} to ${LOAN_MONTHS.max}`,
    );
  }
}

function assertAprBps(aprBps: number): void {
  if (
    !Number.isInteger(aprBps) ||
    aprBps < LENDER_APR_BPS.min ||
    aprBps > LENDER_APR_BPS.max
  ) {
    throw new RangeError(
      `aprBps must be an integer from ${LENDER_APR_BPS.min} to ${LENDER_APR_BPS.max}`,
    );
  }
}

/**
 * Equal monthly installment that amortizes `principalUnits` over `termMonths`, in token units
 * rounded up to a multiple of 100. Mirrors `LoanMath.monthlyInstallment`: it reverts, here throws
 * `RangeError`, outside 3 to 36 months and 750 to 1200 bps, and has no zero-rate branch.
 */
export function monthlyInstallmentUnits(
  principalUnits: bigint,
  aprBps: number,
  termMonths: number,
): bigint {
  assertTermMonths(termMonths);
  assertAprBps(aprBps);
  if (principalUnits < 0n) {
    throw new RangeError("principalUnits must be non-negative");
  }

  // Monthly rate is a deliberately truncated WAD fraction, exactly like the contract.
  const r = (BigInt(aprBps) * WAD) / BPS_TIMES_MONTHS_PER_YEAR;
  const growth = WAD + r;
  let pow = WAD;
  for (let i = 0; i < termMonths; i++) {
    pow = mulDiv(pow, growth, WAD);
  }
  // installment = P * r * pow / (pow - 1), a single ceiling mulDiv.
  const raw = mulDiv(principalUnits, r * pow, (pow - WAD) * WAD, "ceil");
  return roundUpToRupiah(raw);
}

export interface LoanTotals {
  installment: bigint;
  totalDue: bigint;
  totalInterest: bigint;
}

/** Disbursement totals as `KoperasiPool.disburse` and `DirectLoanBook`'s first funding compute them. */
export function loanTotals(
  principalUnits: bigint,
  aprBps: number,
  termMonths: number,
): LoanTotals {
  const installment = monthlyInstallmentUnits(
    principalUnits,
    aprBps,
    termMonths,
  );
  const totalDue = installment * BigInt(termMonths);
  return { installment, totalDue, totalInterest: totalDue - principalUnits };
}

/**
 * Whole days the oldest unpaid installment is overdue; 0 when current or fully paid.
 * Installment `k` is due at `scheduleStart + k * 30 days`. Timestamps are unix seconds.
 * Mirrors `LoanMath.daysPastDue`.
 */
export function daysPastDue(
  scheduleStart: number,
  scheduleDue: bigint,
  scheduleMonths: number,
  paidSinceSchedule: bigint,
  now: number,
): number {
  if (scheduleDue === 0n) return 0;
  if (
    !Number.isInteger(scheduleMonths) ||
    scheduleMonths < 1 ||
    scheduleMonths > MAX_UINT8
  ) {
    throw new RangeError(
      "scheduleMonths must be an integer from 1 to 255 when scheduleDue is greater than 0",
    );
  }

  const months = BigInt(scheduleMonths);
  const k = (paidSinceSchedule * months) / scheduleDue + 1n;
  if (k > months) return 0;

  const dueTs = BigInt(scheduleStart) + k * SECONDS_PER_MONTH;
  const nowTs = BigInt(now);
  return nowTs > dueTs ? Number((nowTs - dueTs) / SECONDS_PER_DAY) : 0;
}

/** Interest share of a repayment, pro rata to the schedule, rounded down. Mirrors `LoanMath.interestPart`. */
export function interestPart(
  amount: bigint,
  totalInterest: bigint,
  totalDue: bigint,
): bigint {
  return mulDiv(amount, totalInterest, totalDue);
}

export interface LoanState {
  principal: bigint;
  totalDue: bigint;
  totalInterest: bigint;
  paid: bigint;
  principalRepaid: bigint;
}

export interface RepaymentSplit {
  principalPart: bigint;
  interestPart: bigint;
}

/**
 * Principal and interest parts of a repayment on a live (active or restructured) loan.
 * Mirrors `KoperasiPool._repay`: pro-rata interest rounded down, principal capped at what remains,
 * and a payment that settles the loan closes the remaining principal.
 */
export function splitRepayment(
  state: LoanState,
  amount: bigint,
): RepaymentSplit {
  if (amount <= 0n) {
    throw new RangeError("amount must be greater than 0");
  }
  const remainingDue = state.totalDue - state.paid;
  if (amount > remainingDue) {
    throw new RangeError("amount exceeds the remaining amount due");
  }

  const remainingPrincipal = state.principal - state.principalRepaid;
  if (amount === remainingDue) {
    if (remainingPrincipal > amount) {
      throw new RangeError(
        "inconsistent loan state: principal exceeds the final payment",
      );
    }
    return {
      principalPart: remainingPrincipal,
      interestPart: amount - remainingPrincipal,
    };
  }

  const proRata = interestPart(amount, state.totalInterest, state.totalDue);
  // Not Math.min: it does not accept bigint.
  let principalPart = amount - proRata;
  if (principalPart > remainingPrincipal) principalPart = remainingPrincipal;
  return { principalPart, interestPart: amount - principalPart };
}

/**
 * Installment after `KoperasiPool.restructure`: the remaining due spread over `newMonths`,
 * `ceil(ceil(remainingDue / newMonths) / 100) * 100`.
 */
export function restructuredInstallment(
  remainingDue: bigint,
  newMonths: number,
): bigint {
  assertTermMonths(newMonths);
  if (remainingDue < 0n) {
    throw new RangeError("remainingDue must be non-negative");
  }
  return roundUpToRupiah(ceilDiv(remainingDue, BigInt(newMonths)));
}
