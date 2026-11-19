const WEEKS_PER_YEAR = 52;
const PRECISION = 1e-12;
const MAX_ITERATIONS = 200;

/** Nominal annual rate as a fraction: `aprBps / 10000`. */
export function nominalAnnualRate(aprBps: number): number {
  return aprBps / 10_000;
}

export interface Cashflow {
  principal: bigint;
  installment: bigint;
  termWeeks: number;
}

/**
 * Effective annual rate of the actual installment cashflow (rounding included): the weekly IRR
 * `r` solving `sum(installment / (1 + r)^k) = principal`, compounded as `(1 + r)^52 - 1`.
 * Display only; the contract never uses it.
 */
export function effectiveAnnualRate(cashflow: Cashflow): number {
  const { principal, installment, termWeeks } = cashflow;
  if (principal <= 0n || installment <= 0n) {
    throw new RangeError("principal and installment must be positive");
  }
  if (!Number.isInteger(termWeeks) || termWeeks < 1) {
    throw new RangeError("termWeeks must be a positive integer");
  }
  if (installment * BigInt(termWeeks) < principal) {
    throw new RangeError("installments return less than the principal");
  }

  // Normalised so the equation is sum(ratio / (1 + r)^k) = 1.
  const ratio = Number(installment) / Number(principal);
  const presentValue = (r: number): number => {
    let sum = 0;
    for (let k = 1; k <= termWeeks; k++) {
      sum += ratio / (1 + r) ** k;
    }
    return sum;
  };

  if (installment * BigInt(termWeeks) === principal) return 0;

  let lo = 0;
  let hi = 1;
  while (presentValue(hi) > 1) hi *= 2;
  for (let i = 0; i < MAX_ITERATIONS && hi - lo > PRECISION; i++) {
    const mid = (lo + hi) / 2;
    if (presentValue(mid) > 1) lo = mid;
    else hi = mid;
  }
  const weekly = (lo + hi) / 2;
  return (1 + weekly) ** WEEKS_PER_YEAR - 1;
}
