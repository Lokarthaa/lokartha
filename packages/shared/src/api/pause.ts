import { z } from "zod";
import { PreparedTransaction } from "./common";

/** The call the admin's wallet sends to pause or unpause. */
export const PauseTransaction = PreparedTransaction;
export type PauseTransaction = z.infer<typeof PauseTransaction>;

/** A pause or unpause that was recorded from its receipt. */
export const PauseView = z.object({
  id: z.uuid(),
  scope: z.enum(["pool", "global"]),
  koperasiId: z.uuid().nullable(),
  action: z.enum(["pause", "unpause"]),
  status: z.literal("confirmed"),
  txHash: z.string(),
  confirmedAt: z.iso.datetime(),
});
export type PauseView = z.infer<typeof PauseView>;
