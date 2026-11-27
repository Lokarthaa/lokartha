import { z } from "zod";

/** The most days an advance may run the day for in one request; it walks them one by one. */
export const MAX_RUN_DAYS = 31;

/** The body of `POST /admin/sim/advance`. */
export const SimAdvanceBody = z.strictObject({
  days: z.number().int().min(0).max(120).optional(),
  hours: z.number().int().min(0).max(23).optional(),
});
export type SimAdvanceBody = z.infer<typeof SimAdvanceBody>;

/** `?runDay=true` runs each day the advance passes. */
export const RunDayQuery = z.enum(["true", "false"]).optional();

/** What running one simulated day did. */
export const SimDayResult = z.object({
  /** The simulated day that ran, `YYYY-MM-DD` (UTC). */
  day: z.iso.date(),
  /** Loans whose sales were recorded by this run (none that already had the day's). */
  loans: z.number().int().nonnegative(),
  /** Splits queued for the pool, including the ones that took over from a rejected split. */
  repaymentsQueued: z.number().int().nonnegative(),
  /** Rupiah credited to the borrowers' accounts as `sales_income`. */
  incomeCredited: z.number().int().nonnegative(),
  /** Rupiah given back to the borrowers as `sales_refund`, for splits the chain rejected. */
  refunded: z.number().int().nonnegative(),
  /** Collection cases opened, or moved to another stage or day count. */
  casesUpdated: z.number().int().nonnegative(),
  /** Notifications written to the outbox (none that were already there). */
  notificationsWritten: z.number().int().nonnegative(),
  /** Applications whose day failed and was left for the next run. */
  failed: z.array(z.string()),
  /** Koperasi whose pool was reconciled at the end of the day. */
  reconciled: z.number().int().nonnegative(),
  /** Reconciliation alarms this day opened. */
  alarmsOpened: z.number().int().nonnegative(),
  /** Koperasi whose reconciliation failed and was left for the next run. */
  reconcileFailed: z.array(z.string()),
});
export type SimDayResult = z.infer<typeof SimDayResult>;

/** The answer to an advance: where the clock stands, and each day it ran with `runDay=true`. */
export const SimAdvanced = z.object({
  nowMs: z.number().int(),
  offsetMs: z.number().int().nonnegative(),
  days: z.array(SimDayResult).optional(),
});
export type SimAdvanced = z.infer<typeof SimAdvanced>;

/** What `GET /admin/sim/clock` returns: the clock, how far it is ahead of real time, and the chain's latest block time. */
export const SimClockRead = z.object({
  nowMs: z.number().int(),
  offsetMs: z.number().int().nonnegative(),
  chainTimeMs: z.number().int().nonnegative(),
});
export type SimClockRead = z.infer<typeof SimClockRead>;
