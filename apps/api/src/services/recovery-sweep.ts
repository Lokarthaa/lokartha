import { poolGovernanceAbi } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress, zeroHash } from "viem";
import { koperasi, poolRecoveries, relayerJobs } from "../db/schema";
import { enqueue, type JobRow } from "../relayer/jobs";
import { lower } from "../util/values";
import { audit } from "./audit";
import { logFailure } from "./log-failure";
import { poolOf } from "./pool-gate";
import {
  pendingOnChain,
  type RecoveryRow,
  recoveryLockOf,
} from "./pool-recovery";
import { type SweepDeps, sweepReads } from "./withdrawal-sweep";

/** Executions that revert in a row, for no reason the governance names, before the recovery is rejected. */
export const MAX_EXECUTE_REVERTS = 3;

/** How long a recovery that keeps failing for no reason the governance names waits before it is tried again (seconds, on the chain's clock). */
const RETRY_BACKOFF_S = 3600;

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

/** What a reverted job makes of its recovery, and what its count of unnamed execution reverts becomes. */
interface Outcome {
  status: RecoveryRow["status"];
  executeReverts: number;
  /** The recovery is not tried again before the chain's clock passes this (seconds). */
  retryAfterS?: number;
}

/**
 * Where a reverted job leaves its recovery. `held` says whether the governance
 * still holds a recovery: the third unexplained execution revert in a row
 * rejects it only when it does not (a recovery the chain still holds is not
 * given up on; `retry_after` moves out by `RETRY_BACKOFF_S`). Undefined for a
 * recovery that moves nowhere.
 */
async function outcomeOf(
  recovery: RecoveryRow,
  reason: string,
  held: () => Promise<boolean>,
): Promise<Outcome | undefined> {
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
      if (reverts < MAX_EXECUTE_REVERTS) {
        return { status: "pending", executeReverts: reverts };
      }
      return (await held())
        ? {
            status: "pending",
            executeReverts: reverts,
            retryAfterS: RETRY_BACKOFF_S,
          }
        : { status: "rejected", executeReverts: reverts };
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

/** What the chain says when an execution failed unexplained: whether the governance still holds a recovery, and its clock (seconds). */
async function readChain(
  deps: Pick<SweepDeps, "db" | "client">,
  recovery: RecoveryRow,
): Promise<{ held: boolean; nowS: number }> {
  const { governance } = await poolOf(deps.db, recovery.koperasiId);
  const [held, block] = await Promise.all([
    pendingOnChain(deps.client, governance),
    deps.client.getBlock({ blockTag: "latest" }),
  ]);
  return { held: held.id !== zeroHash, nowS: Number(block.timestamp) };
}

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
  deps: Pick<SweepDeps, "db" | "client">,
  stuck: StuckRecovery,
): Promise<boolean> {
  const { job } = stuck;
  const status = stuck.recovery.status;
  if (status !== "executing" && status !== "cancelling") return false;
  const column = WAITING_JOB[status];
  const error = job.lastError ?? "";
  // The chain is asked before the lock is taken, and only when the answer can matter (an execution that failed for no reason the governance names).
  const asksChain =
    status === "executing" &&
    !FINAL_REVERTS.includes(error) &&
    !RETRY_REVERTS.includes(error);
  const chain = asksChain ? await readChain(deps, stuck.recovery) : undefined;
  return deps.db.transaction(async (tx) => {
    await tx.execute(recoveryLockOf(stuck.recovery.id));
    const [current] = await tx
      .select()
      .from(poolRecoveries)
      .where(eq(poolRecoveries.id, stuck.recovery.id));
    if (current?.status !== status || current[column] !== job.id) return false;
    const outcome = await outcomeOf(
      current,
      error,
      async () => chain?.held ?? false,
    );
    if (!outcome) return false;
    const retryAfter =
      outcome.retryAfterS === undefined || !chain
        ? undefined
        : new Date((chain.nowS + outcome.retryAfterS) * 1000);
    const [row] = await tx
      .update(poolRecoveries)
      .set({
        status: outcome.status,
        executeReverts: outcome.executeReverts,
        // When it is tried again; the governance's own due time (`executable_at`) is not touched.
        ...(retryAfter ? { retryAfter } : {}),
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
 *   in a row makes it `rejected` (error kept) only if the governance holds no
 *   recovery any more; if it still holds it, the recovery stays `pending`, is
 *   not tried again for an hour (`retry_after`), and the error is kept.
 * - `cancelRecovery` reverted: back to `pending`, to be signed and queued under
 *   a key of its own (`rejected` when the governance holds no recovery).
 *
 * A recovery that fails to settle is logged and does not stop the others.
 * Returns how many recoveries moved.
 */
export async function settleRevertedRecoveries(
  deps: Pick<SweepDeps, "db" | "client">,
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
      logFailure(
        "recovery_settle_failed",
        { kind: "recovery", id: item.recovery.id },
        error,
      );
    }
  }
  return moved;
}

/**
 * Settles a recovery the governance no longer holds, which no job of ours
 * explains: `rejected`, with the error kept. A governance that ran it (its
 * `recoveredAt` is at or after the time the recovery was due) did it by some
 * other call: `ExecutedOutOfBand`, logged, and none of the handler's effects
 * are applied here (they are for an operator to look at); otherwise it was
 * cancelled the same way: `NoPendingRecovery`. Returns whether it moved.
 */
async function settleGone(
  deps: Pick<SweepDeps, "db" | "client">,
  recovery: RecoveryRow,
  governance: `0x${string}`,
): Promise<boolean> {
  const recoveredAt = await deps.client.readContract({
    address: governance,
    abi: poolGovernanceAbi,
    functionName: "recoveredAt",
  });
  const dueS = Math.floor((recovery.executableAt?.getTime() ?? 0) / 1000);
  const error =
    recoveredAt !== 0n && recoveredAt >= BigInt(dueS)
      ? "ExecutedOutOfBand"
      : "NoPendingRecovery";
  const moved = await deps.db.transaction(async (tx) => {
    await tx.execute(recoveryLockOf(recovery.id));
    const [row] = await tx
      .update(poolRecoveries)
      .set({ status: "rejected", lastError: error, updatedAt: sql`now()` })
      .where(
        and(
          eq(poolRecoveries.id, recovery.id),
          eq(poolRecoveries.status, "pending"),
        ),
      )
      .returning({ id: poolRecoveries.id });
    if (!row) return false;
    await audit(tx, {
      actorUserId: null,
      action: "recovery.rejected",
      objectType: "pool_recovery",
      objectId: recovery.id,
      meta: { koperasiId: recovery.koperasiId, error },
    });
    return true;
  });
  if (moved && error === "ExecutedOutOfBand") {
    logFailure(
      "recovery_executed_out_of_band",
      { kind: "recovery", id: recovery.id },
      new Error(error),
      "error",
    );
  }
  return moved;
}

/** How long a recovery the governance does not hold is left alone before the chain is asked about it again (ms, wall clock: it is read from `updated_at`). */
const MISMATCH_REREAD_MS = 10 * 60_000;

/**
 * Whether a recovery noted as `RecoveryMismatch` was read less than
 * `MISMATCH_REREAD_MS` ago. The note is `last_error`, and `updated_at` is the
 * time it was last read.
 */
const readRecently = (recovery: RecoveryRow): boolean =>
  recovery.lastError === "RecoveryMismatch" &&
  Date.now() - recovery.updatedAt.getTime() < MISMATCH_REREAD_MS;

/** Notes that the governance holds another recovery than this one: nothing is queued for it. Logged once; `updated_at` marks each read. */
async function noteMismatch(
  deps: Pick<SweepDeps, "db">,
  recovery: RecoveryRow,
): Promise<void> {
  await deps.db
    .update(poolRecoveries)
    .set({ lastError: "RecoveryMismatch", updatedAt: sql`now()` })
    .where(
      and(
        eq(poolRecoveries.id, recovery.id),
        eq(poolRecoveries.status, "pending"),
      ),
    );
  if (recovery.lastError !== "RecoveryMismatch") {
    logFailure(
      "recovery_mismatch",
      { kind: "recovery", id: recovery.id },
      new Error("RecoveryMismatch"),
      "error",
    );
  }
}

/**
 * Queues `executeRecovery` for each `pending` recovery that the governance
 * holds (its id is the recovery's own, read from the chain: one that holds none,
 * or another, is settled or noted instead, see `settleGone` and `noteMismatch`)
 * and that the chain's own clock says may run now (by the governance's time,
 * the recovery's own `executable_at`, and its `retry_after`, which a failing
 * recovery moves out), unless its pool is
 * paused (the call would revert). The recovery is `executing`; running again
 * queues nothing twice: the key is the recovery's, and a call that reverted and
 * was undone gets a key of its own from the job it follows. Returns how many
 * were queued.
 */
export async function executeDueRecoveries(deps: SweepDeps): Promise<number> {
  const { db, client } = deps;
  const reads = deps.reads ?? sweepReads(client);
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
  const chainNowMs = await reads.chainNowMs();
  let queued = 0;
  const queueOne = async ({
    recovery,
    pool,
    governance,
  }: (typeof waiting)[number]): Promise<boolean> => {
    if (!pool || !governance) return false;
    // Not due by our own record: the chain is not asked yet.
    if (
      !recovery.executableAt ||
      recovery.executableAt.getTime() > chainNowMs
    ) {
      return false;
    }
    if (readRecently(recovery)) return false;
    const held = await pendingOnChain(client, getAddress(governance));
    if (held.id === zeroHash) {
      await settleGone(deps, recovery, getAddress(governance));
      return false;
    }
    if (lower(held.id) !== lower(recovery.recoveryId)) {
      await noteMismatch(deps, recovery);
      return false;
    }
    // A recovery that keeps failing waits out its back-off (which the chain was still asked about above, to see it run some other way); and the governance's own due time can be later than ours.
    if (
      (recovery.retryAfter?.getTime() ?? 0) > chainNowMs ||
      Number(held.executableAt) * 1000 > chainNowMs
    ) {
      return false;
    }
    if (await reads.paused(pool)) return false;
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
      logFailure(
        "recovery_execute_failed",
        { kind: "recovery", id: item.recovery.id },
        error,
      );
    }
  }
  return queued;
}
