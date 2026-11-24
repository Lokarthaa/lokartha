import { z } from "zod";
import { BindingRef } from "../proofs/types";
import { CHANGE_KINDS } from "./changes";
import { Rupiah, Units } from "./common";
import { CHAIN_LOAN_STATUSES } from "./loans";
import { RECONCILIATION_RUN_STATUSES } from "./reconciliation";

/** An exact amount in token units that may be negative, as a decimal string. */
const SignedUnits = z.string().regex(/^-?\d+$/);

/** The most items one page of a pool's history holds. */
export const POOL_HISTORY_PAGE = 100;

export const POOL_HISTORY_KINDS = [
  "deposit",
  "disbursement",
  "repayment",
  "withdrawal",
  "change",
  "recovery",
  "pause",
  "unpause",
] as const;

/**
 * Where an event stands: only what the chain has confirmed is listed. A
 * change or a recovery that was on chain keeps its place with how it ended
 * (`superseded` by a later one, `rejected` when it kept failing to run).
 */
export const POOL_HISTORY_STATUSES = [
  "settled",
  "confirmed",
  "requested",
  "paid",
  "proposed",
  "executed",
  "cancelled",
  "superseded",
  "rejected",
] as const;

/**
 * `GET /pools/:koperasiId?before=`: the page of history after a cursor, which
 * is the `nextCursor` of the page before (opaque) or, to start from a moment,
 * a time (ISO 8601): the events strictly older than it.
 */
export const PoolTransparencyQuery = z.strictObject({
  before: z.string().min(1).max(200).optional(),
});
export type PoolTransparencyQuery = z.infer<typeof PoolTransparencyQuery>;

/**
 * The pool's figures as the chain holds them at one block. Each Rupiah figure
 * is floored and also given exactly, in token units (100 per Rupiah), as a
 * string. `interestReceived` is what the loans were paid beyond the principal
 * they repaid; `serviceFee` is always 0 in this version: the API only lets a
 * pool's parameters be set with a service fee of 0 (`serviceFeeBps` is the
 * literal 0 of `SetParams`), so every interest Rupiah paid stays in the pool.
 */
export const PoolFigures = z.strictObject({
  idleCash: Rupiah,
  idleCashUnits: Units,
  outstandingPrincipal: Rupiah,
  outstandingPrincipalUnits: Units,
  pendingWithdrawals: Rupiah,
  pendingWithdrawalsUnits: Units,
  totalWrittenDown: Rupiah,
  totalWrittenDownUnits: Units,
  interestReceived: Rupiah,
  interestReceivedUnits: Units,
  serviceFee: Rupiah,
  /** The pool's own flag or the global one: what the pool enforces. */
  paused: z.boolean(),
  /** The factory's flag alone. */
  globalPaused: z.boolean(),
});
export type PoolFigures = z.infer<typeof PoolFigures>;

/**
 * A loan of the pool, anonymous. `ref` is the first 8 hex characters of the
 * loan's id on chain (the hash of its application reference, which the
 * chain shows for every loan) and nothing else names a person or an
 * application.
 */
export const PoolLoan = z.strictObject({
  ref: z.string().regex(/^[0-9a-f]{8}$/),
  grade: z.enum(["A", "B", "C"]),
  principal: Rupiah,
  tenorWeeks: z.number().int().positive(),
  status: z.enum(CHAIN_LOAN_STATUSES),
  daysPastDue: z.number().int().nonnegative(),
});
export type PoolLoan = z.infer<typeof PoolLoan>;

/** The detail of an event: the kind of a change, the source of a repayment or the scope of a pause. */
export const POOL_HISTORY_DETAILS = [
  ...CHANGE_KINDS,
  "va",
  "qris",
  "pool",
  "global",
] as const;

/**
 * One event of the pool's history. `amount` is Rupiah, for the money events;
 * `detail` says what kind of change, which source a repayment came from
 * (`va` or `qris`) or the scope of a pause (`pool` or `global`).
 * `txHash` is that of the confirmed transaction, for a link to an explorer.
 * `at` is on one timeline for every kind, the database's clock.
 */
export const PoolHistoryItem = z.strictObject({
  kind: z.enum(POOL_HISTORY_KINDS),
  amount: Rupiah.optional(),
  status: z.enum(POOL_HISTORY_STATUSES),
  /** ISO 8601. */
  at: z.iso.datetime(),
  txHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
  detail: z.enum(POOL_HISTORY_DETAILS).optional(),
});
export type PoolHistoryItem = z.infer<typeof PoolHistoryItem>;

/** The latest reconciliation run of the pool and how many alarms are open. */
export const PoolReconciliation = z.strictObject({
  status: z.enum(RECONCILIATION_RUN_STATUSES),
  /** The simulated day, `YYYY-MM-DD`. */
  simDay: z.iso.date(),
  differenceUnits: SignedUnits,
  pendingJobs: z.number().int().nonnegative(),
  openAlarms: z.number().int().nonnegative(),
});
export type PoolReconciliation = z.infer<typeof PoolReconciliation>;

/**
 * What `GET /pools/:koperasiId` returns, for the members of the koperasi:
 * figures read from the chain at one block, the loans without a name, the
 * newest history (with the cursor of the next page) and the latest
 * reconciliation (null before the first run).
 * No name, id, address or amount of a person is in it.
 */
export const PoolTransparency = z.strictObject({
  figures: PoolFigures,
  loans: z.array(PoolLoan),
  history: z.array(PoolHistoryItem).max(POOL_HISTORY_PAGE),
  /** Pass it as `before` to read the page after this one; null when this is the last. */
  nextCursor: z.string().nullable(),
  reconciliation: PoolReconciliation.nullable(),
});
export type PoolTransparency = z.infer<typeof PoolTransparency>;

/** What `GET /applications/:id/proof-binding` returns, for the borrower who owns the application: the two references a source proof must carry. */
export const ProofBinding = z.strictObject({
  applicationRef: BindingRef,
  applicantRef: BindingRef,
});
export type ProofBinding = z.infer<typeof ProofBinding>;
