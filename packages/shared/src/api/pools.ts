import { z } from "zod";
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

/** Where an event stands: only what the chain has confirmed is listed. */
export const POOL_HISTORY_STATUSES = [
  "settled",
  "confirmed",
  "requested",
  "paid",
  "proposed",
  "executed",
  "cancelled",
] as const;

/** `GET /pools/:koperasiId?before=`: the page of history older than that time (ISO 8601). */
export const PoolTransparencyQuery = z.strictObject({
  before: z.iso.datetime().optional(),
});
export type PoolTransparencyQuery = z.infer<typeof PoolTransparencyQuery>;

/**
 * The pool's figures as the chain holds them at one block. Each Rupiah figure
 * is floored and also given exactly, in token units (100 per Rupiah), as a
 * string. `interestReceived` is what the loans were paid beyond the principal
 * they repaid; `serviceFee` is always 0 in this version.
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

/** A loan of the pool, anonymous: the first 8 hex characters of its application reference and nothing that names a person. */
export const PoolLoan = z.strictObject({
  ref: z.string().regex(/^[0-9a-f]{8}$/),
  grade: z.enum(["A", "B", "C"]),
  principal: Rupiah,
  tenorWeeks: z.number().int().positive(),
  status: z.enum(CHAIN_LOAN_STATUSES),
  daysPastDue: z.number().int().nonnegative(),
});
export type PoolLoan = z.infer<typeof PoolLoan>;

/**
 * One event of the pool's history. `amount` is Rupiah, for the money events;
 * `detail` says what kind of change, which source a repayment came from
 * (`va` or `qris`) or the scope of a pause (`pool` or `global`).
 * `txHash` is that of the confirmed transaction, for a link to an explorer.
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
  detail: z.string().optional(),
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
 * newest history and the latest reconciliation (null before the first run).
 * No name, id, address or amount of a person is in it.
 */
export const PoolTransparency = z.strictObject({
  figures: PoolFigures,
  loans: z.array(PoolLoan),
  history: z.array(PoolHistoryItem).max(POOL_HISTORY_PAGE),
  reconciliation: PoolReconciliation.nullable(),
});
export type PoolTransparency = z.infer<typeof PoolTransparency>;

/** What `GET /applications/:id/proof-binding` returns, for the borrower who owns the application: the two references a source proof must carry. */
export const ProofBinding = z.strictObject({
  applicationRef: z.string(),
  applicantRef: z.string(),
});
export type ProofBinding = z.infer<typeof ProofBinding>;
