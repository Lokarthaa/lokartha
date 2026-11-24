import { z } from "zod";
import { PreparedTransaction, SigningState } from "./common";

export const RECOVERY_STATUSES = [
  "proposed",
  "pending",
  "executing",
  "executed",
  "cancelling",
  "cancelled",
  "rejected",
  /** Prepared, never recorded, and replaced by a later preparation. */
  "discarded",
] as const;

/** The governance allows at most 10 signers per role. */
export const MAX_SIGNERS_PER_ROLE = 10;

const SignerIds = z.array(z.uuid()).min(1).max(MAX_SIGNERS_PER_ROLE);

/** The body of `POST /admin/koperasi/:id/recovery/transaction`: the users who sign for the koperasi after the recovery, by role. Wallets are the koperasi's own, never the request's. */
export const RecoverySignersBody = z.strictObject({
  officers: SignerIds,
  managers: SignerIds,
  supervisors: SignerIds,
});
export type RecoverySignersBody = z.infer<typeof RecoverySignersBody>;

/** The call the admin's wallet sends to propose the recovery. */
export const RecoveryTransaction = PreparedTransaction;
export type RecoveryTransaction = z.infer<typeof RecoveryTransaction>;

/** A recovery as the koperasi's staff and the admin read it: users, never wallets. */
export const RecoveryView = z.object({
  id: z.uuid(),
  status: z.enum(RECOVERY_STATUSES),
  /** When the governance lets it run, as an ISO time; null until the admin's proposal is recorded. */
  executableAt: z.iso.datetime().nullable(),
  newSigners: z.object({
    officers: z.array(z.uuid()),
    managers: z.array(z.uuid()),
    supervisors: z.array(z.uuid()),
  }),
  /** A manager or supervisor of the old set has signed the cancellation. */
  cancel: SigningState,
  /** The governance's error name when a call of the recovery reverted. */
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type RecoveryView = z.infer<typeof RecoveryView>;

/** The answer to a read and to a confirmation: the latest recovery, or null when the koperasi has had none. */
export const RecoveryRead = z.object({ recovery: RecoveryView.nullable() });
export type RecoveryRead = z.infer<typeof RecoveryRead>;
