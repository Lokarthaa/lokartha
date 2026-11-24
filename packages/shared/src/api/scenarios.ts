import { z } from "zod";
import { Uuid } from "./common";

/** The bounds of a demo deposit in Rupiah: the same as a real deposit. */
export const MIN_SCENARIO_DEPOSIT = 1;
export const MAX_SCENARIO_DEPOSIT = 1_000_000_000_000;

/** The body of `POST /admin/scenarios/held-deposit`. */
export const HeldDepositBody = z.strictObject({
  koperasiId: Uuid,
  /** Rupiah. */
  amount: z.number().int().min(MIN_SCENARIO_DEPOSIT).max(MAX_SCENARIO_DEPOSIT),
});
export type HeldDepositBody = z.infer<typeof HeldDepositBody>;

/** What the held-deposit scenario left: a pending deposit, and when its alarm shows. */
export const HeldDepositResult = z.strictObject({
  depositId: Uuid,
  note: z.string(),
});
export type HeldDepositResult = z.infer<typeof HeldDepositResult>;

/** The body of `POST /admin/scenarios/rogue-operator`. */
export const RogueOperatorBody = z.strictObject({ koperasiId: Uuid });
export type RogueOperatorBody = z.infer<typeof RogueOperatorBody>;

/**
 * One call the relayer key tried, simulated only. `subject` says what it used
 * (for example `under_review_loan` or `no_loan`, `registered_signers`,
 * `pool_cash` or `empty_pool`), `error` is the contract error that refused it
 * (null when nothing did), `detail` the decoded status for an `InvalidStatus`,
 * and `expected` whether that error is the guard the attempt is about: a
 * refusal by anything else (a pause, an empty pool) is reported as it is.
 */
export const RogueAttempt = z.strictObject({
  attempt: z.string(),
  subject: z.string(),
  reverted: z.boolean(),
  error: z.string().nullable(),
  detail: z.string().nullable(),
  expected: z.boolean(),
  /** Only for the attempt to redirect the off-ramp: whether it already is the relayer's address, read at the same block. */
  offRampIsRelayer: z.boolean().optional(),
});
export type RogueAttempt = z.infer<typeof RogueAttempt>;

/** What the rogue-operator scenario found: every attempt, none of them sent. */
export const RogueOperatorResult = z.strictObject({
  attempts: z.array(RogueAttempt),
});
export type RogueOperatorResult = z.infer<typeof RogueOperatorResult>;
