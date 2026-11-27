/**
 * Bigint port of `contracts/src/libraries/LoanMath.sol` and the repayment split of
 * `KoperasiPool._repay` / `KoperasiPool.restructure`. Results must stay bit-identical to the
 * contract, so nothing here uses floating point. Contract reverts become `RangeError`.
 */

const WAD = 10n ** 18n;
/** `BPS * 52`: converts an APR in bps to a weekly rate. */
const BPS_TIMES_WEEKS_PER_YEAR = 520_000n;
/** Installments round up to whole Rupiah (100 token units). */
const RUPIAH = 100n;
/** The contract's bounds of a loan's term and APR (`Limits`). */
export const MIN_WEEKS = 2;
export const MAX_WEEKS = 12;
export const MAX_APR_BPS = 3600;
const MAX_UINT8 = 255;
const SECONDS_PER_DAY = 86_400n;
const SECONDS_PER_WEEK = 7n * SECONDS_PER_DAY;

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

function assertTermWeeks(termWeeks: number): void {
  if (
    !Number.isInteger(termWeeks) ||
    termWeeks < MIN_WEEKS ||
    termWeeks > MAX_WEEKS
  ) {
    throw new RangeError(
      `termWeeks must be an integer from ${MIN_WEEKS} to ${MAX_WEEKS}`,
    );
  }
}

function assertAprBps(aprBps: number): void {
  if (!Number.isInteger(aprBps) || aprBps < 0 || aprBps > MAX_APR_BPS) {
    throw new RangeError(`aprBps must be an integer from 0 to ${MAX_APR_BPS}`);
  }
}

/**
 * Equal weekly installment that amortizes `principalUnits` over `termWeeks`, in token units
 * rounded up to a multiple of 100. Mirrors `LoanMath.weeklyInstallment`.
 */
export function weeklyInstallmentUnits(
  principalUnits: bigint,
  aprBps: number,
  termWeeks: number,
): bigint {
  assertTermWeeks(termWeeks);
  assertAprBps(aprBps);
  if (principalUnits < 0n) {
    throw new RangeError("principalUnits must be non-negative");
  }

  let raw: bigint;
  if (aprBps === 0) {
    raw = ceilDiv(principalUnits, BigInt(termWeeks));
  } else {
    // Weekly rate is a deliberately truncated WAD fraction, exactly like the contract.
    const r = (BigInt(aprBps) * WAD) / BPS_TIMES_WEEKS_PER_YEAR;
    const growth = WAD + r;
    let pow = WAD;
    for (let i = 0; i < termWeeks; i++) {
      pow = mulDiv(pow, growth, WAD);
    }
    // installment = P * r * pow / (pow - 1), a single ceiling mulDiv.
    raw = mulDiv(principalUnits, r * pow, (pow - WAD) * WAD, "ceil");
  }
  return roundUpToRupiah(raw);
}

export interface LoanTotals {
  installment: bigint;
  totalDue: bigint;
  totalInterest: bigint;
}

/** Disbursement totals as `KoperasiPool.disburse` computes them. */
export function loanTotals(
  principalUnits: bigint,
  aprBps: number,
  termWeeks: number,
): LoanTotals {
  const installment = weeklyInstallmentUnits(principalUnits, aprBps, termWeeks);
  const totalDue = installment * BigInt(termWeeks);
  return { installment, totalDue, totalInterest: totalDue - principalUnits };
}

/**
 * Whole days the oldest unpaid installment is overdue; 0 when current or fully paid.
 * Timestamps are unix seconds. Mirrors `LoanMath.daysPastDue`.
 */
export function daysPastDue(
  scheduleStart: number,
  scheduleDue: bigint,
  scheduleWeeks: number,
  paidSinceSchedule: bigint,
  now: number,
): number {
  if (scheduleDue === 0n) return 0;
  if (
    !Number.isInteger(scheduleWeeks) ||
    scheduleWeeks < 1 ||
    scheduleWeeks > MAX_UINT8
  ) {
    throw new RangeError(
      "scheduleWeeks must be an integer from 1 to 255 when scheduleDue is greater than 0",
    );
  }

  const weeks = BigInt(scheduleWeeks);
  const k = (paidSinceSchedule * weeks) / scheduleDue + 1n;
  if (k > weeks) return 0;

  const dueTs = BigInt(scheduleStart) + k * SECONDS_PER_WEEK;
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
 * Installment after `KoperasiPool.restructure`: the remaining due spread over `newWeeks`,
 * `ceil(ceil(remainingDue / newWeeks) / 100) * 100`.
 */
export function restructuredInstallment(
  remainingDue: bigint,
  newWeeks: number,
): bigint {
  assertTermWeeks(newWeeks);
  if (remainingDue < 0n) {
    throw new RangeError("remainingDue must be non-negative");
  }
  return roundUpToRupiah(ceilDiv(remainingDue, BigInt(newWeeks)));
}
