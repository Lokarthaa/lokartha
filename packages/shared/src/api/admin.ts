import { z } from "zod";
import { Rupiah, Units, Uuid } from "./common";
import { RECONCILIATION_RUN_STATUSES } from "./reconciliation";

/** The statuses of an application in the database, in the order of its life. */
export const APPLICATION_STATUSES = [
  "draft",
  "submitted",
  "under_review",
  "approved",
  "rejected",
  "cancelled",
  "active",
  "repaid",
  "restructured",
  "defaulted",
  "written_off",
] as const;

/** The last reconciliation run of a koperasi, as the overview shows it. */
export const OverviewReconciliation = z.strictObject({
  status: z.enum(RECONCILIATION_RUN_STATUSES),
  /** The simulated day, `YYYY-MM-DD` (UTC). */
  simDay: z.iso.date(),
});
export type OverviewReconciliation = z.infer<typeof OverviewReconciliation>;

/**
 * One koperasi in the admin overview. The chain figures are null while the
 * koperasi has no pool. The loan counts are the database's statuses, only the
 * ones that have a loan. Nothing here names a person or a wallet.
 */
export const KoperasiOverviewItem = z.strictObject({
  id: Uuid,
  name: z.string(),
  hasPool: z.boolean(),
  paused: z.boolean().nullable(),
  globalPaused: z.boolean().nullable(),
  idleCash: Rupiah.nullable(),
  idleCashUnits: Units.nullable(),
  outstandingPrincipal: Rupiah.nullable(),
  outstandingPrincipalUnits: Units.nullable(),
  loans: z.partialRecord(
    z.enum(APPLICATION_STATUSES),
    z.number().int().positive(),
  ),
  openAlarms: z.number().int().nonnegative(),
  lastReconciliation: OverviewReconciliation.nullable(),
});
export type KoperasiOverviewItem = z.infer<typeof KoperasiOverviewItem>;

/** What `GET /admin/koperasi/overview` returns: every koperasi, the chain figures all read at one block. */
export const KoperasiOverview = z.strictObject({
  /** The block the chain figures were read at; null when no koperasi has a pool. */
  blockNumber: z.string().regex(/^\d+$/).nullable(),
  koperasi: z.array(KoperasiOverviewItem),
});
export type KoperasiOverview = z.infer<typeof KoperasiOverview>;
