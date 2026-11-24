import { z } from "zod";
import { Rupiah, Units, Uuid } from "./common";
import { REPAYMENT_SOURCES, REPAYMENT_STATUSES } from "./payments";

/** Where a loan stands in collections, by its days past due. */
export const COLLECTION_STAGES = [
  "current",
  "reminder",
  "field_visit",
  "restructure_option",
  "late",
  "default_ready",
  "written_off",
] as const;

/** The pool's `LoanStatus` of a loan that has been paid out. */
export const CHAIN_LOAN_STATUSES = [
  "Active",
  "Restructured",
  "Repaid",
  "Defaulted",
  "WrittenOff",
] as const;

/**
 * What `GET /loans/:applicationId` returns: the loan as the pool holds it, in
 * Rupiah, with the payments on record and the stage of its collection case.
 *
 * `paid`, `principal`, `totalDue`, `weeklyInstallment` and `writtenDown` are
 * whole Rupiah on chain. The principal repaid is a pro rata share and can fall
 * between two Rupiah, so it and what remains of the principal are floored to
 * Rupiah and also given exactly, in token units (100 per Rupiah), as strings.
 * `remainingPrincipal` is that floor, which makes it the largest whole-Rupiah
 * write-down the contract accepts; the sub-Rupiah remainder stays on the loan.
 *
 * A payment whose mint the chain reverted shows as `rejected` here even when
 * its row has not been marked yet, and counts for nothing in `remainingDue`.
 */
export const LoanReadSchema = z.strictObject({
  applicationId: Uuid,
  status: z.enum(CHAIN_LOAN_STATUSES),
  principal: Rupiah,
  totalDue: Rupiah,
  paid: Rupiah,
  weeklyInstallment: Rupiah,
  /** ISO 8601. */
  scheduleStart: z.iso.datetime(),
  scheduleWeeks: z.number().int().positive(),
  daysPastDue: z.number().int().nonnegative(),
  restructureCount: z.number().int().nonnegative(),
  principalRepaid: Rupiah,
  principalRepaidUnits: Units,
  writtenDown: Rupiah,
  remainingPrincipal: Rupiah,
  remainingPrincipalUnits: Units,
  /** What the loan still owes, less what the payments on their way will pay. */
  remainingDue: Rupiah,
  /** Every payment on record, newest first. */
  payments: z.array(
    z.strictObject({
      id: Uuid,
      source: z.enum(REPAYMENT_SOURCES),
      amount: Rupiah,
      status: z.enum(REPAYMENT_STATUSES),
      /** The simulated day (UTC date), for a QRIS split only. */
      simDay: z.iso.date().optional(),
      createdAt: z.iso.datetime(),
    }),
  ),
  /** Null until the loan has a collection case. */
  collectionStage: z.enum(COLLECTION_STAGES).nullable(),
});
export type LoanRead = z.infer<typeof LoanReadSchema>;
