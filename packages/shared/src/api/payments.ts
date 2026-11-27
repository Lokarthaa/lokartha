import { z } from "zod";
import { Uuid } from "./common";

/** Where a repayment comes from: the borrower's own payment, or a QRIS sales split. */
export const REPAYMENT_SOURCES = ["va_manual", "qris_split"] as const;
/** Where a repayment stands: the mint is on its way, the pool took it, or the chain refused it. */
export const REPAYMENT_STATUSES = ["minting", "settled", "rejected"] as const;

/** The smallest and largest payment, in whole Rupiah. */
export const MIN_REPAYMENT = 1;
export const MAX_REPAYMENT = 1_000_000_000_000;

/** The smallest and largest cash deposit to a koperasi's virtual account, in whole Rupiah. */
export const MIN_DEPOSIT = 1;
export const MAX_DEPOSIT = 1_000_000_000_000;

/** The body of `POST /loans/:applicationId/payments`. */
export const PaymentBody = z.strictObject({
  amount: z.number().int().min(MIN_REPAYMENT).max(MAX_REPAYMENT),
});
export type PaymentBody = z.infer<typeof PaymentBody>;

/** The answer to a payment: its row and the queued mint. */
export const PaymentQueued = z.object({
  repaymentId: Uuid,
  jobId: Uuid,
});
export type PaymentQueued = z.infer<typeof PaymentQueued>;

/** A payment as the borrower reads it back. */
export const PaymentView = z.object({
  id: Uuid,
  /** Rupiah. */
  amount: z.number().int().positive(),
  source: z.enum(REPAYMENT_SOURCES),
  status: z.enum(REPAYMENT_STATUSES),
  jobId: Uuid.nullable(),
  /** Why the chain refused it, for a rejected payment. */
  lastError: z.string().nullable(),
});
export type PaymentView = z.infer<typeof PaymentView>;
