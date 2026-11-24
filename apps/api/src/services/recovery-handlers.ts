import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { type Address, getAddress } from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import {
  koperasi,
  poolChanges,
  poolRecoveries,
  poolSignedApprovals,
  withdrawals,
} from "../db/schema";
import type { JobHandler } from "../relayer/handlers";
import type { JobRow } from "../relayer/jobs";
import { emitted } from "../util/receipt-events";
import { lower } from "../util/values";
import { audit } from "./audit";
import { notifyPoolSigners, type PoolNotificationKind } from "./notifier";
import { changeLockOf } from "./pool-changes";
import type { RecoveryRow } from "./pool-recovery";
import { tell } from "./withdrawal-handlers";
import { lockOf, simDayOf } from "./withdrawals";

/** The recovery of a confirmed job, with the governance the job must have called. */
async function recoveryOfJob(
  tx: Db,
  job: JobRow,
  column: "executeJobId" | "cancelJobId",
  status: RecoveryRow["status"],
): Promise<RecoveryRow & { governance: Address }> {
  const [row] = await tx
    .select({
      recovery: poolRecoveries,
      governance: koperasi.governanceAddress,
    })
    .from(poolRecoveries)
    .innerJoin(koperasi, eq(koperasi.id, poolRecoveries.koperasiId))
    .where(eq(poolRecoveries[column], job.id));
  if (!row?.governance) throw new Error(`${job.kind} job has no recovery`);
  if (row.recovery.status !== status) {
    throw new Error(
      `${job.kind} confirmed for a recovery in ${row.recovery.status}`,
    );
  }
  if (lower(job.toAddress) !== lower(row.governance)) {
    throw new Error(`${job.kind} did not call the koperasi's governance`);
  }
  return { ...row.recovery, governance: getAddress(row.governance) };
}

/** Moves the recovery from `from` to `to`; throws when it is not in `from` any more. */
async function moveRecovery(
  tx: Db,
  id: string,
  from: RecoveryRow["status"],
  to: RecoveryRow["status"],
): Promise<void> {
  const [moved] = await tx
    .update(poolRecoveries)
    .set({ status: to, updatedAt: sql`now()` })
    .where(and(eq(poolRecoveries.id, id), eq(poolRecoveries.status, from)))
    .returning({ id: poolRecoveries.id });
  if (!moved) throw new Error(`recovery ${id} is not ${from}`);
}

/** The ids, in one order so two runs never wait on each other. */
const inOrder = (ids: readonly string[]): string[] => [...ids].sort();

/**
 * Changes the old signers had going die with them: the governance's signer
 * epoch moved on, so a change it holds would revert `StaleChange` and one still
 * being signed or proposed carries signatures it would not take. Each is
 * `superseded` (under its own lock, and only if it is still where it was), and
 * the signers are told once for each.
 */
async function supersedeChanges(
  tx: Db,
  clock: Clock,
  koperasiId: string,
): Promise<void> {
  const open = await tx
    .select({ id: poolChanges.id })
    .from(poolChanges)
    .where(
      and(
        eq(poolChanges.koperasiId, koperasiId),
        inArray(poolChanges.status, ["signing", "proposing", "pending"]),
      ),
    );
  for (const id of inOrder(open.map((change) => change.id))) {
    await tx.execute(changeLockOf(id));
    const [row] = await tx
      .update(poolChanges)
      .set({
        status: "superseded",
        statusBeforeCancel: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(poolChanges.id, id),
          inArray(poolChanges.status, ["signing", "proposing", "pending"]),
        ),
      )
      .returning({ id: poolChanges.id, koperasiId: poolChanges.koperasiId });
    if (!row) continue;
    await audit(tx, {
      actorUserId: null,
      action: "change.superseded",
      objectType: "pool_change",
      objectId: row.id,
      meta: { koperasiId },
    });
    await tell(tx, clock, row, "change_superseded");
  }
}

/**
 * A withdrawal that is still being signed is not on chain, and what was signed
 * for it is void: it is cancelled here, and the signers are told. One the pool
 * already holds is the pool's, and is left as it is.
 */
async function cancelSigningWithdrawals(
  tx: Db,
  clock: Clock,
  koperasiId: string,
): Promise<void> {
  const open = await tx
    .select({ id: withdrawals.id })
    .from(withdrawals)
    .where(
      and(
        eq(withdrawals.koperasiId, koperasiId),
        eq(withdrawals.status, "signing"),
      ),
    );
  for (const id of inOrder(open.map((withdrawal) => withdrawal.id))) {
    await tx.execute(lockOf(id));
    const [row] = await tx
      .update(withdrawals)
      .set({ status: "cancelled", updatedAt: sql`now()` })
      .where(and(eq(withdrawals.id, id), eq(withdrawals.status, "signing")))
      .returning({
        id: withdrawals.id,
        koperasiId: withdrawals.koperasiId,
        amount: withdrawals.amount,
      });
    if (!row) continue;
    await audit(tx, {
      actorUserId: null,
      action: "withdrawal.cancelled",
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId, reason: "recovery" },
    });
    await tell(tx, clock, row, "withdrawal_cancelled", { amount: row.amount });
  }
}

/** Tells the signers of a koperasi what became of a recovery. */
async function notify(
  tx: Db,
  clock: Clock,
  row: Pick<RecoveryRow, "id" | "koperasiId">,
  kind: PoolNotificationKind,
  recipients?: readonly string[],
): Promise<void> {
  await notifyPoolSigners(tx, {
    koperasiId: row.koperasiId,
    kind,
    subjectId: row.id,
    simDay: simDayOf(clock),
    recipients,
    payload: {},
  });
}

/**
 * Runs when the governance's `executeRecovery` is confirmed: its own
 * `RecoveryExecuted` must name this recovery. The recovery is `executed`, and in
 * the same transaction what the old signers had going dies with them: their
 * changes are superseded, the withdrawals they were still signing are
 * cancelled, and whatever they signed that no job carries yet is marked as
 * carried by this job so it can never be sent. Membership roles in the
 * database are not touched: the chain says who signs. The new signers and the
 * staff the koperasi had when the proposal was recorded are told.
 */
export const recoveryExecutedConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await recoveryOfJob(tx, job, "executeJobId", "executing");
    const event = emitted(
      receipt,
      row.governance,
      "RecoveryExecuted",
      (args) => lower(args.recoveryId) === lower(row.recoveryId),
    );
    if (!event) throw new Error("no matching RecoveryExecuted event");
    await moveRecovery(tx, row.id, "executing", "executed");
    await cancelSigningWithdrawals(tx, clock, row.koperasiId);
    await supersedeChanges(tx, clock, row.koperasiId);
    await tx
      .update(poolSignedApprovals)
      .set({ consumedByJobId: job.id })
      .where(
        and(
          eq(poolSignedApprovals.koperasiId, row.koperasiId),
          isNull(poolSignedApprovals.consumedByJobId),
        ),
      );
    await audit(tx, {
      actorUserId: null,
      action: "recovery.executed",
      objectType: "pool_recovery",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    const { officers, managers, supervisors } = row.newSigners;
    await notify(tx, clock, row, "recovery_executed", [
      ...new Set([
        ...(row.oldSigners ?? []),
        ...officers,
        ...managers,
        ...supervisors,
      ]),
    ]);
  };

/**
 * Runs when the governance's `cancelRecovery` is confirmed: its own
 * `RecoveryCancelled` must name this recovery. The recovery is `cancelled`, and
 * the signers are told.
 */
export const recoveryCancelledConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await recoveryOfJob(tx, job, "cancelJobId", "cancelling");
    const event = emitted(
      receipt,
      row.governance,
      "RecoveryCancelled",
      (args) => lower(args.recoveryId) === lower(row.recoveryId),
    );
    if (!event) throw new Error("no matching RecoveryCancelled event");
    await moveRecovery(tx, row.id, "cancelling", "cancelled");
    await audit(tx, {
      actorUserId: null,
      action: "recovery.cancelled",
      objectType: "pool_recovery",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    await notify(tx, clock, row, "recovery_cancelled");
  };
