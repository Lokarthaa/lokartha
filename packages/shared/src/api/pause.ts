import { z } from "zod";
import { PreparedTransaction } from "./common";

/** The call the admin's wallet sends to pause or unpause. */
export const PauseTransaction = PreparedTransaction;
export type PauseTransaction = z.infer<typeof PauseTransaction>;

/** Whether a pause belongs to one koperasi's pool or to every pool (the factory's). */
export const POOL_PAUSE_SCOPES = ["pool", "global"] as const;
/** What a pause event does. */
export const POOL_PAUSE_ACTIONS = ["pause", "unpause"] as const;
/** Where a pause event stands; only a `confirmed` one is shown. */
export const POOL_PAUSE_STATUSES = [
  "prepared",
  "confirmed",
  "discarded",
] as const;

/** A pause or unpause that was recorded from its receipt. */
export const PauseView = z.object({
  id: z.uuid(),
  scope: z.enum(POOL_PAUSE_SCOPES),
  koperasiId: z.uuid().nullable(),
  action: z.enum(POOL_PAUSE_ACTIONS),
  status: z.literal("confirmed"),
  txHash: z.string(),
  confirmedAt: z.iso.datetime(),
});
export type PauseView = z.infer<typeof PauseView>;
