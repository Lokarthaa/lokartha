import { and, eq, isNull, sql } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { koperasi, poolChanges, poolSignedApprovals } from "../db/schema";
import type { JobHandler } from "../relayer/handlers";
import type { JobRow } from "../relayer/jobs";
import { emitted } from "../util/receipt-events";
import { lower } from "../util/values";
import { audit } from "./audit";
import {
  type ChangeKind,
  kindCode,
  payloadAddress,
  payloadRef,
} from "./change-payloads";
import type { ChangeRow } from "./pool-changes";
import { activateWithdrawalAccount } from "./pool-provisioning";
import { tell } from "./withdrawal-handlers";

/** The change of a confirmed job, with the governance the job must have called. */
async function changeOfJob(
  tx: Db,
  job: JobRow,
  column: "proposeJobId" | "executeJobId" | "cancelJobId",
  status: ChangeRow["status"],
): Promise<ChangeRow & { governance: Address }> {
  const [row] = await tx
    .select({ change: poolChanges, governance: koperasi.governanceAddress })
    .from(poolChanges)
    .innerJoin(koperasi, eq(koperasi.id, poolChanges.koperasiId))
    .where(eq(poolChanges[column], job.id));
  if (!row?.governance) throw new Error(`${job.kind} job has no change`);
  if (row.change.status !== status) {
    throw new Error(
      `${job.kind} confirmed for a change in ${row.change.status}`,
    );
  }
  if (lower(job.toAddress) !== lower(row.governance)) {
    throw new Error(`${job.kind} did not call the koperasi's governance`);
  }
  return { ...row.change, governance: getAddress(row.governance) };
}

/** Moves the change from `from` to `to`; throws when it is not in `from` any more. */
async function moveChange(
  tx: Db,
  id: string,
  from: ChangeRow["status"],
  patch: Partial<typeof poolChanges.$inferInsert> & {
    status: ChangeRow["status"];
  },
): Promise<void> {
  const [moved] = await tx
    .update(poolChanges)
    .set({ ...patch, updatedAt: sql`now()` })
    .where(and(eq(poolChanges.id, id), eq(poolChanges.status, from)))
    .returning({ id: poolChanges.id });
  if (!moved) throw new Error(`change ${id} is not ${from}`);
}

/**
 * Runs when the governance's `proposeChange` is confirmed: its own
 * `ChangeProposed` must carry this change's kind and payload. The change is
 * then `pending` until the time the event gives, with the id the governance
 * gave it, and the signers are told.
 */
export const proposeConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await changeOfJob(tx, job, "proposeJobId", "proposing");
    const event = emitted(
      receipt,
      row.governance,
      "ChangeProposed",
      (args) =>
        Number(args.kind) === kindCode(row.kind as ChangeKind) &&
        lower(args.payload) === lower(row.payload) &&
        typeof args.changeId === "string",
    );
    if (!event) throw new Error("no matching ChangeProposed event");
    const executableAt = new Date(Number(event.executableAt) * 1000);
    await moveChange(tx, row.id, "proposing", {
      status: "pending",
      changeId: String(event.changeId),
      executableAt,
    });
    await audit(tx, {
      actorUserId: null,
      action: "change.proposed",
      objectType: "pool_change",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    await tell(tx, clock, row, "change_proposed", {
      executableAt: executableAt.toISOString(),
    });
  };

/** The id the governance gave the change, which the confirmed job's event must name. */
const idOf = (row: ChangeRow): string => lower(row.changeId);

/**
 * Runs when the governance's `executeChange` is confirmed: its own
 * `ChangeExecuted` must name this change. The change is `executed`, and the
 * signers are told. A new withdrawal account becomes the koperasi's active one.
 */
export const executeConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await changeOfJob(tx, job, "executeJobId", "executing");
    const event = emitted(
      receipt,
      row.governance,
      "ChangeExecuted",
      (args) => lower(args.changeId) === idOf(row),
    );
    if (!event) throw new Error("no matching ChangeExecuted event");
    await moveChange(tx, row.id, "executing", { status: "executed" });
    if (row.kind === "SetWithdrawalAccount") {
      const done = await activateWithdrawalAccount(
        tx,
        row.koperasiId,
        payloadRef(row.payload as Hex),
      );
      if (!done) throw new Error("the new withdrawal account is not on record");
    }
    if (row.kind === "RemoveSigner") {
      // What the removed signer signed and no job carries yet is void: a call that took it would revert.
      const removed = payloadAddress("RemoveSigner", row.payload as Hex);
      await tx
        .update(poolSignedApprovals)
        .set({ consumedByJobId: job.id })
        .where(
          and(
            eq(poolSignedApprovals.koperasiId, row.koperasiId),
            sql`lower(${poolSignedApprovals.signerAddress}) = ${removed.toLowerCase()}`,
            isNull(poolSignedApprovals.consumedByJobId),
          ),
        );
    }
    await audit(tx, {
      actorUserId: null,
      action: "change.executed",
      objectType: "pool_change",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    await tell(tx, clock, row, "change_executed");
  };

/**
 * Runs when the governance's `cancelChange` is confirmed: its own
 * `ChangeCancelled` must name this change. The change is `cancelled`, and the
 * signers are told.
 */
export const cancelChangeConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await changeOfJob(tx, job, "cancelJobId", "cancelling");
    const event = emitted(
      receipt,
      row.governance,
      "ChangeCancelled",
      (args) => lower(args.changeId) === idOf(row),
    );
    if (!event) throw new Error("no matching ChangeCancelled event");
    await moveChange(tx, row.id, "cancelling", { status: "cancelled" });
    await audit(tx, {
      actorUserId: null,
      action: "change.cancelled",
      objectType: "pool_change",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    await tell(tx, clock, row, "change_cancelled");
  };
