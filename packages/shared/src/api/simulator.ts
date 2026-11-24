import { z } from "zod";

/** A whole number written in decimal in a query string, within `min` and `max`. */
const queryInt = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,13}$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

/** The most Rupiah the simulator takes as a pool's value. */
export const MAX_SIM_POOL_VALUE = 1_000_000_000_000;

/**
 * `GET /simulator`: a pool's value in whole Rupiah, how much of it is lent
 * out, the share of that written down, the APR (at most the contract's 36%)
 * and the term in weeks.
 */
export const SimulatorQuery = z.strictObject({
  poolValue: queryInt(1, MAX_SIM_POOL_VALUE),
  utilizationBps: queryInt(0, 10_000),
  lossRateBps: queryInt(0, 10_000),
  aprBps: queryInt(0, 3600),
  termWeeks: queryInt(2, 12),
});
export type SimulatorQuery = z.infer<typeof SimulatorQuery>;

/** An exact amount in token units that may be negative, as a decimal string. */
const SignedUnits = z.string().regex(/^-?\d+$/);

/**
 * One cycle's projection, in whole Rupiah (rounded down) and exact units. The
 * net return is negative when the losses exceed the interest.
 */
export const SimulatorResult = z.strictObject({
  interestEarned: z.number().int().nonnegative(),
  interestEarnedUnits: z.string().regex(/^\d+$/),
  lossWrittenDown: z.number().int().nonnegative(),
  lossWrittenDownUnits: z.string().regex(/^\d+$/),
  netReturn: z.number().int(),
  netReturnUnits: SignedUnits,
});
export type SimulatorResult = z.infer<typeof SimulatorResult>;
