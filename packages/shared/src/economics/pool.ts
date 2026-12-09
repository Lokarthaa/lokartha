import { loanTotals } from "./annuity";

const BPS = 10_000n;

export interface PoolYieldInput {
  /** Pool value in token units. */
  poolValue: bigint;
  utilizationBps: number;
  lossRateBps: number;
  aprBps: number;
  termMonths: number;
  serviceFeeBps: number;
}

export interface PoolYield {
  interestEarned: bigint;
  feePaid: bigint;
  lossWrittenDown: bigint;
  /** `interestEarned - feePaid - lossWrittenDown`; negative when losses exceed the net interest. */
  netReturn: bigint;
}

function assertBps(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new RangeError(`${name} must be an integer from 0 to 10000`);
  }
}

/**
 * Simple one-cycle projection for the simulator. Utilization sets the principal lent out, the
 * interest comes from the contract schedule on that principal, the loss is a share of the
 * principal and the service fee is a share of the interest. All divisions round down.
 */
export function projectPoolYield(p: PoolYieldInput): PoolYield {
  assertBps("utilizationBps", p.utilizationBps);
  assertBps("lossRateBps", p.lossRateBps);
  assertBps("serviceFeeBps", p.serviceFeeBps);
  if (p.poolValue < 0n) {
    throw new RangeError("poolValue must be non-negative");
  }

  const lent = (p.poolValue * BigInt(p.utilizationBps)) / BPS;
  const interestEarned =
    lent === 0n ? 0n : loanTotals(lent, p.aprBps, p.termMonths).totalInterest;
  const feePaid = (interestEarned * BigInt(p.serviceFeeBps)) / BPS;
  const lossWrittenDown = (lent * BigInt(p.lossRateBps)) / BPS;
  return {
    interestEarned,
    feePaid,
    lossWrittenDown,
    netReturn: interestEarned - feePaid - lossWrittenDown,
  };
}
