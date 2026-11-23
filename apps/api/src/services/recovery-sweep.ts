import { koperasiPoolAbi } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress } from "viem";
import { koperasi, poolRecoveries, relayerJobs } from "../db/schema";
import { enqueue, type JobRow } from "../relayer/jobs";
import { audit } from "./audit";
import { logFailure } from "./log-failure";
import { type RecoveryRow, recoveryLockOf } from "./pool-recovery";
import type { SweepDeps } from "./withdrawal-sweep";

/** Executions that revert in a row, for no reason the governance names, before the recovery is rejected. */
export const MAX_EXECUTE_REVERTS = 3;

/** The governance's reverts that only say "not now": the same call is queued again. */
const RETRY_REVERTS: readonly string[] = ["TimelockNotElapsed", "PoolPaused"];
/**
 * The governance's reverts that no waiting cures: it holds no recovery any more
 * (it was executed or cancelled by some other call), or the signer set it holds
 * cannot be registered. The recovery is rejected at once, and a new one can be
 * proposed.
 */
const FINAL_REVERTS: readonly string[] = [
  "NoPendingRecovery",
  "InvalidSignerCount",
  "SignerAlreadyRegistered",
  "ZeroAddress",
];

/**
 * Where a reverted job leaves its recovery, and what its count of unnamed
 * execution reverts becomes. Undefined for a recovery that moves nowhere.
 */
function outcomeOf(
  recovery: RecoveryRow,
  reason: string,
): { status: RecoveryRow["status"]; executeReverts: number } | undefined {
  switch (recovery.status) {
    case "cancelling":
      // Nothing to cancel on chain any more, or the cancellation did not happen: it can be signed again.
      return reason === "NoPendingRecovery"
        ? { status: "rejected", executeReverts: recovery.executeReverts }
        : { status: "pending", executeReverts: recovery.executeReverts };
    case "executing": {
      if (FINAL_REVERTS.includes(reason)) {
        return { status: "rejected", executeReverts: recovery.executeReverts };
      }
      // Not now: it is queued again, and the run of unexplained reverts starts over.
      if (RETRY_REVERTS.includes(reason)) {
        return { status: "pending", executeReverts: 0 };
      }
      const reverts = recovery.executeReverts + 1;
      return {
        status: reverts >= MAX_EXECUTE_REVERTS ? "rejected" : "pending",
        executeReverts: reverts,
      };
    }
    default:
      return undefined;
  }
}

/** The job column that holds the call a recovery in `status` is waiting on. */
const WAITING_JOB = {
  executing: "executeJobId",
  cancelling: "cancelJobId",
} as const;

/** A recovery waiting on a call, and that call, as they were read together. */
export interface StuckRecovery {
  recovery: RecoveryRow;
  job: JobRow;
}

/**
 * Settles one recovery against its reverted job. `stuck` is a snapshot that
 * may be old: under the recovery's lock the row is read again, and nothing
 * changes unless it is still in the same status and still waits on that very
 * job (a retry or a cancellation may have moved it on since). The count of
 * unnamed execution reverts is taken from the locked row. Returns whether the
 * recovery moved.
 */
export async function settleStuckRecovery(
  deps: Pick<SweepDeps, "db">,
  stuck: StuckRecovery,
): Promise<boolean> {
  const { job } = stuck;
  const status = stuck.recovery.status;
  if (status !== "executing" && status !== "cancelling") return false;
  const column = WAITING_JOB[status];
  const error = job.lastError ?? "";
  return deps.db.transaction(async (tx) => {
    await tx.execute(recoveryLockOf(stuck.recovery.id));
    const [current] = await tx
      .select()
      .from(poolRecoveries)
      .where(eq(poolRecoveries.id, stuck.recovery.id));
    if (current?.status !== status || current[column] !== job.id) return false;
    const outcome = outcomeOf(current, error);
    if (!outcome) return false;
    const [row] = await tx
      .update(poolRecoveries)
      .set({
        status: outcome.status,
        executeReverts: outcome.executeReverts,
        statusBeforeCancel: null,
        lastError: error || null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(poolRecoveries.id, current.id),
          eq(poolRecoveries.status, status),
          eq(poolRecoveries[column], job.id),
        ),
      )
      .returning({
        id: poolRecoveries.id,
        koperasiId: poolRecoveries.koperasiId,
      });
    if (!row) return false;
    await audit(tx, {
      actorUserId: null,
      action: `recovery.${outcome.status}`,
      objectType: "pool_recovery",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id, error },
    });
    return true;
  });
}

/**
 * Reads what a reverted job of a recovery said, which no handler sees (a
 * handler runs only for a confirmed job), and leaves the recovery where it can
 * go on:
 *
 * - `executeRecovery` reverted because it was too early or the pool was paused:
 *   back to `pending`, for the sweeper to queue again. Because the governance
 *   holds no recovery, or cannot register its signers: `rejected` at once. For
 *   any other reason: back to `pending` the same way, but the third such revert
 *   in a row makes it `rejected`, with the error kept.
 * - `cancelRecovery` reverted: back to `pending`, to be signed and queued under
 *   a key of its own (`rejected` when the governance holds no recovery).
 *
 * A recovery that fails to settle is logged and does not stop the others.
 * Returns how many recoveries moved.
 */
export async function settleRevertedRecoveries(
  deps: Pick<SweepDeps, "db">,
): Promise<number> {
  const stuck = await deps.db
    .select({ recovery: poolRecoveries, job: relayerJobs })
    .from(poolRecoveries)
    .innerJoin(
      relayerJobs,
      sql`${relayerJobs.id} = case ${poolRecoveries.status} when 'cancelling' then ${poolRecoveries.cancelJobId} else ${poolRecoveries.executeJobId} end`,
    )
    .where(
      and(
        inArray(poolRecoveries.status, ["executing", "cancelling"]),
        eq(relayerJobs.status, "reverted"),
      ),
    );
  let moved = 0;
  for (const item of stuck) {
    try {
      if (await settleStuckRecovery(deps, item)) moved += 1;
    } catch (error) {
      logFailure("recovery_settle_failed", item.recovery.id, error);
    }
  }
  return moved;
}

/**
 * Queues `executeRecovery` for each `pending` recovery the chain's own clock
 * says the governance lets run now, unless its pool is paused (the call would
 * revert). The recovery is `executing`; running again queues nothing twice: the
 * key is the recovery's, and a call that reverted and was undone gets a key of
 * its own from the job it follows. Returns how many were queued.
 */
export async function executeDueRecoveries(deps: SweepDeps): Promise<number> {
  const { db, client } = deps;
  const waiting = await db
    .select({
      recovery: poolRecoveries,
      pool: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(poolRecoveries)
    .innerJoin(koperasi, eq(koperasi.id, poolRecoveries.koperasiId))
    .where(eq(poolRecoveries.status, "pending"));
  // Nothing waits: no need to ask the chain what time it is.
  if (waiting.length === 0) return 0;
  const { timestamp } = await client.getBlock({ blockTag: "latest" });
  const chainNowMs = Number(timestamp) * 1000;
  let queued = 0;
  const queueOne = async ({
    recovery,
    pool,
    governance,
  }: (typeof waiting)[number]): Promise<boolean> => {
    if (!pool || !governance) return false;
    if (
      !recovery.executableAt ||
      recovery.executableAt.getTime() > chainNowMs
    ) {
      return false;
    }
    const paused = await client.readContract({
      address: getAddress(pool),
      abi: koperasiPoolAbi,
      functionName: "paused",
    });
    if (paused) return false;
    return db.transaction(async (tx) => {
      await tx.execute(recoveryLockOf(recovery.id));
      const [current] = await tx
        .select()
        .from(poolRecoveries)
        .where(eq(poolRecoveries.id, recovery.id));
      if (current?.status !== "pending") return false;
      const job = await enqueue(tx, {
        kind: "executeRecovery",
        // A call that reverted and was undone queues a new one, under the key of the one it follows.
        idempotencyKey: current.executeJobId
          ? `recovery-exec:${current.id}:${current.executeJobId}`
          : `recovery-exec:${current.id}`,
        sender: "relayer",
        address: getAddress(governance),
        abi: "governance",
        functionName: "executeRecovery",
        args: [],
        koperasiId: current.koperasiId,
      });
      await tx
        .update(poolRecoveries)
        .set({
          status: "executing",
          executeJobId: job.id,
          lastError: null,
          updatedAt: sql`now()`,
        })
        .where(eq(poolRecoveries.id, current.id));
      return true;
    });
  };
  for (const item of waiting) {
    try {
      if (await queueOne(item)) queued += 1;
    } catch (error) {
      // One recovery that cannot be queued does not stop the others: the next run tries again.
      logFailure("recovery_execute_failed", item.recovery.id, error);
    }
  }
  return queued;
}
