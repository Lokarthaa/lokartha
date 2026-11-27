import { z } from "zod";
import { SigningState } from "./common";

export const WITHDRAWAL_STATUSES = [
  "signing",
  "requesting",
  "pending",
  "executing",
  "paying_out",
  "paid",
  "cancelling",
  "cancelled",
  "blocked",
  "rejected",
] as const;

/** The most withdrawals a list answers with. */
export const WITHDRAWAL_PAGE = 100;

/** The body of `POST /koperasi/:id/withdrawals`: a positive amount in whole rupiah (400 otherwise). Whether the pool holds that much idle is the pool's to say (409). */
export const WithdrawalRequestBody = z.strictObject({
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type WithdrawalRequestBody = z.infer<typeof WithdrawalRequestBody>;

/** A withdrawal as a staff member reads it in a list. */
export const WithdrawalSummary = z.object({
  id: z.uuid(),
  amount: z.number().int().positive(),
  status: z.enum(WITHDRAWAL_STATUSES),
  /** When the pool lets it run, as an ISO time; null until the pool has taken the request. */
  executableAt: z.iso.datetime().nullable(),
  /** The pool's error name when a call of the withdrawal reverted. */
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type WithdrawalSummary = z.infer<typeof WithdrawalSummary>;

/** One withdrawal, with what each signer has done. */
export const WithdrawalDetail = WithdrawalSummary.extend({
  signing: z.object({
    manager: SigningState,
    supervisor: SigningState,
    /** A signer has signed the cancellation. */
    cancel: SigningState,
  }),
});
export type WithdrawalDetail = z.infer<typeof WithdrawalDetail>;

export const WithdrawalList = z.object({
  withdrawals: z.array(WithdrawalSummary).max(WITHDRAWAL_PAGE),
});
export type WithdrawalList = z.infer<typeof WithdrawalList>;

/** The answer to `POST /koperasi/:id/withdrawals`: the withdrawal, waiting for its signatures. */
export const WithdrawalCreated = z.object({
  id: z.uuid(),
  amount: z.number().int().positive(),
  status: z.literal("signing"),
});
export type WithdrawalCreated = z.infer<typeof WithdrawalCreated>;

/** The answer to `POST /koperasi/:id/withdrawals/:wid/discard`: the withdrawal, dropped before anything was sent on chain. */
export const WithdrawalDiscarded = z.object({
  id: z.uuid(),
  status: z.literal("cancelled"),
});
export type WithdrawalDiscarded = z.infer<typeof WithdrawalDiscarded>;
