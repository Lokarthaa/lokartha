import { z } from "zod";
import { Rupiah, Units } from "./common";

/** The pool's parameters as the governance holds them, with Rupiah for amounts and seconds for the delay. */
export const PoolParams = z.strictObject({
  /** Annual rate in basis points, for grades A, B and C. */
  aprBps: z.tuple([
    z.number().int().nonnegative(),
    z.number().int().nonnegative(),
    z.number().int().nonnegative(),
  ]),
  maxLoanBps: z.number().int().nonnegative(),
  /** Rupiah. */
  singleApprovalLimit: Rupiah,
  maxOverrideBps: z.number().int().nonnegative(),
  withdrawDelaySeconds: z.number().int().nonnegative(),
  serviceFeeBps: z.number().int().nonnegative(),
});
export type PoolParams = z.infer<typeof PoolParams>;

/** A recovery the governance holds: its id on chain and when it lets it run (ISO 8601). */
export const PendingRecovery = z.strictObject({
  recoveryId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  executableAt: z.iso.datetime(),
});
export type PendingRecovery = z.infer<typeof PendingRecovery>;

/**
 * What `GET /koperasi/:id/pool` returns, read from the chain. `paused` is the
 * pool's own flag or the global one (what the pool enforces); `globalPaused`
 * is the factory's flag alone.
 *
 * `pendingWithdrawals` is whole Rupiah. Idle cash and the outstanding
 * principal can fall between two Rupiah (a service fee, a pro rata share of
 * the principal repaid), so each is floored to Rupiah and also given exactly,
 * in token units (100 per Rupiah), as a string.
 */
export const PoolRead = z.strictObject({
  poolAddress: z.string(),
  paused: z.boolean(),
  globalPaused: z.boolean(),
  params: PoolParams,
  /** The address withdrawals go to. */
  offRamp: z.string(),
  idleCash: Rupiah,
  idleCashUnits: Units,
  pendingWithdrawals: Rupiah,
  outstandingPrincipal: Rupiah,
  outstandingPrincipalUnits: Units,
  /** When the last recovery ran (ISO 8601); null when none has. */
  recoveredAt: z.iso.datetime().nullable(),
  /** Null when the governance holds no recovery. */
  pendingRecovery: PendingRecovery.nullable(),
});
export type PoolRead = z.infer<typeof PoolRead>;
