import { z } from "zod";
import { Uuid } from "./common";

/** A reason for an approval is 10 to 500 characters. */
export const MIN_REASON_LENGTH = 10;
export const MAX_REASON_LENGTH = 500;

/** A restructure's new term, in weeks. */
export const MIN_RESTRUCTURE_WEEKS = 2;
export const MAX_RESTRUCTURE_WEEKS = 12;
/** The most Rupiah a write-down may name; far above any loan, below unsafe integers. */
export const MAX_WRITE_DOWN = 1_000_000_000_000;

/** The signers an approve may need: the officer always, the manager above the single-approval limit. */
export const APPROVAL_SIGNER_KINDS = ["officer", "manager"] as const;

/**
 * The body of `POST /applications/:id/approvals/:action/prepare`. The actions
 * without a reason may send no body at all. `newWeeks` is a restructure's new
 * term and `amount` a write-down's amount in Rupiah.
 */
export const ApprovalPrepareBody = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(MIN_REASON_LENGTH)
    .max(MAX_REASON_LENGTH)
    .optional(),
  newWeeks: z
    .number()
    .int()
    .min(MIN_RESTRUCTURE_WEEKS)
    .max(MAX_RESTRUCTURE_WEEKS)
    .optional(),
  amount: z.number().int().positive().max(MAX_WRITE_DOWN).optional(),
});
export type ApprovalPrepareBody = z.infer<typeof ApprovalPrepareBody>;

/**
 * The answer to a signature: the queued pool call, or, for an approve that
 * still needs another signer, who is missing.
 */
export const ApprovalSigned = z.union([
  z.strictObject({ jobId: Uuid }),
  z.strictObject({ pending: z.array(z.enum(APPROVAL_SIGNER_KINDS)) }),
]);
export type ApprovalSigned = z.infer<typeof ApprovalSigned>;
