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

/** One call the relayer key tried, simulated only: whether it reverted and the contract error it reverted with. */
export const RogueAttempt = z.strictObject({
  attempt: z.string(),
  reverted: z.boolean(),
  error: z.string().nullable(),
});
export type RogueAttempt = z.infer<typeof RogueAttempt>;

/** What the rogue-operator scenario found: every attempt, none of them sent. */
export const RogueOperatorResult = z.strictObject({
  attempts: z.array(RogueAttempt),
});
export type RogueOperatorResult = z.infer<typeof RogueOperatorResult>;
