import { z } from "zod";
import { Rupiah, Units, Uuid } from "./common";

export const RECONCILIATION_RUN_STATUSES = ["ok", "mismatch"] as const;
export const RECONCILIATION_ALARM_KINDS = [
  "escrow_mismatch",
  "deposit_held",
  "qris_gap",
] as const;

/** An exact amount in token units that may be negative, as a decimal string. */
const SignedUnits = z.string().regex(/^-?\d+$/);

/** The most runs a listing returns. */
export const RECONCILIATION_PAGE = 200;

/** The body of `POST /admin/reconciliation/run`: one koperasi, or every koperasi with a pool when absent. */
export const ReconciliationRunBody = z.strictObject({
  koperasiId: Uuid.optional(),
});
export type ReconciliationRunBody = z.infer<typeof ReconciliationRunBody>;

/** `GET /admin/reconciliation?koperasiId&status&alarms&limit`: `alarms` is `open` (the default) or `all`, the resolved ones too. */
export const ReconciliationQuery = z.strictObject({
  koperasiId: Uuid.optional(),
  status: z.enum(RECONCILIATION_RUN_STATUSES).optional(),
  alarms: z.enum(["open", "all"]).optional(),
  limit: z.coerce.number().int().min(1).max(RECONCILIATION_PAGE).optional(),
});
export type ReconciliationQuery = z.infer<typeof ReconciliationQuery>;

/** The body of `POST /admin/reconciliation/alarms/:id/resolve`: why the admin closes the alarm. */
export const ResolveAlarmBody = z.strictObject({
  note: z.string().trim().min(3).max(500),
});
export type ResolveAlarmBody = z.infer<typeof ResolveAlarmBody>;

/**
 * One koperasi's reconciliation of one simulated day. Amounts in units are
 * exact (100 per Rupiah): `differenceUnits` is the escrow less the pool's
 * tokens and the tokens still on their way to be burned, `qrisGapUnits` the
 * day's QRIS splits less what the pool got and what was given back. Nothing
 * here names a person or a wallet.
 */
export const ReconciliationRunView = z.strictObject({
  id: Uuid,
  koperasiId: Uuid,
  /** The simulated day, `YYYY-MM-DD` (UTC). */
  simDay: z.iso.date(),
  status: z.enum(RECONCILIATION_RUN_STATUSES),
  poolUnits: Units,
  inFlightUnits: Units,
  escrowUnits: Units,
  differenceUnits: SignedUnits,
  /** Deposits recorded but not minted to the pool for more than a simulated day. */
  heldDeposits: z.number().int().nonnegative(),
  qrisGapUnits: SignedUnits,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type ReconciliationRunView = z.infer<typeof ReconciliationRunView>;

/** An alarm of a run. `resolvedBy` is null for one a later run closed (its note is `auto`). */
export const ReconciliationAlarmView = z.strictObject({
  id: Uuid,
  koperasiId: Uuid,
  runId: Uuid,
  kind: z.enum(RECONCILIATION_ALARM_KINDS),
  /** Rupiah. */
  amount: Rupiah,
  details: z.record(z.string(), z.unknown()),
  openedAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  resolvedBy: Uuid.nullable(),
  note: z.string().nullable(),
});
export type ReconciliationAlarmView = z.infer<typeof ReconciliationAlarmView>;

/** What `POST /admin/reconciliation/run` returns: the runs it wrote and the koperasi it could not run. */
export const ReconciliationRunResult = z.strictObject({
  runs: z.array(ReconciliationRunView),
  alarmsOpened: z.number().int().nonnegative(),
  failed: z.array(Uuid),
});
export type ReconciliationRunResult = z.infer<typeof ReconciliationRunResult>;

/** What `GET /admin/reconciliation` returns: the runs, newest day first, and the alarms (the open ones, or all, newest first). */
export const ReconciliationList = z.strictObject({
  runs: z.array(ReconciliationRunView).max(RECONCILIATION_PAGE),
  alarms: z.array(ReconciliationAlarmView).max(RECONCILIATION_PAGE),
});
export type ReconciliationList = z.infer<typeof ReconciliationList>;
