import { koperasiPoolAbi } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress } from "viem";
import { koperasi, poolChanges, relayerJobs, withdrawals } from "../db/schema";
import { enqueue, type JobRow } from "../relayer/jobs";
import { audit } from "./audit";
import { logFailure } from "./log-failure";
import { type ChangeRow, changeLockOf } from "./pool-changes";
import { tell } from "./withdrawal-handlers";
import type { SweepDeps } from "./withdrawal-sweep";

/** Executions that revert in a row, for no reason the governance names, before the change is rejected. */
export const MAX_EXECUTE_REVERTS = 3;

/** The governance's reverts that only say "not now": the same call is queued again. */
const RETRY_REVERTS: readonly string[] = ["TimelockNotElapsed", "PoolPaused"];
/** The governance's revert that says the signers who proposed the change are gone. */
const STALE_REVERT = "StaleChange";

/**
 * Where a reverted job leaves its change, and what its count of unnamed
 * execution reverts becomes. Undefined for a change that moves nowhere.
 */
function outcomeOf(
  change: ChangeRow,
  reason: string,
): { status: ChangeRow["status"]; executeReverts: number } | undefined {
  switch (change.status) {
    case "proposing":
      return { status: "rejected", executeReverts: change.executeReverts };
    case "cancelling":
      // The cancellation did not happen: the change is what it was, and can be cancelled again.
      return { status: "pending", executeReverts: change.executeReverts };
    case "executing": {
      if (reason === STALE_REVERT) {
        return { status: "superseded", executeReverts: change.executeReverts };
      }
      // Not now: it is queued again, and the run of unexplained reverts starts over.
      if (RETRY_REVERTS.includes(reason)) {
        return { status: "pending", executeReverts: 0 };
      }
      const reverts = change.executeReverts + 1;
      return {
        status: reverts >= MAX_EXECUTE_REVERTS ? "rejected" : "pending",
        executeReverts: reverts,
      };
    }
    default:
      return undefined;
  }
}

/** The job column that holds the call a change in `status` is waiting on. */
const WAITING_JOB = {
  proposing: "proposeJobId",
  executing: "executeJobId",
  cancelling: "cancelJobId",
} as const;

/** A change waiting on a call, and that call, as they were read together. */
export interface StuckChange {
  change: ChangeRow;
  job: JobRow;
}

/**
 * Settles one change against its reverted job. `stuck` is a snapshot that may
 * be old: under the change's lock the row is read again, and nothing changes
 * unless it is still in the same status and still waits on that very job (a
 * retry or a cancellation may have moved it on since). The count of unnamed
 * execution reverts is taken from the locked row. Returns whether the change
 * moved.
 */
export async function settleStuckChange(
  deps: Pick<SweepDeps, "db" | "clock">,
  stuck: StuckChange,
): Promise<boolean> {
  const { db, clock } = deps;
  const { job } = stuck;
  const status = stuck.change.status;
  if (
    status !== "proposing" &&
    status !== "executing" &&
    status !== "cancelling"
  ) {
    return false;
  }
  const column = WAITING_JOB[status];
  const error = job.lastError ?? "";
  return db.transaction(async (tx) => {
    await tx.execute(changeLockOf(stuck.change.id));
    const [current] = await tx
      .select()
      .from(poolChanges)
      .where(eq(poolChanges.id, stuck.change.id));
    if (current?.status !== status || current[column] !== job.id) return false;
    const outcome = outcomeOf(current, error);
    if (!outcome) return false;
    const [row] = await tx
      .update(poolChanges)
      .set({
        status: outcome.status,
        executeReverts: outcome.executeReverts,
        statusBeforeCancel: null,
        lastError: error || null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(poolChanges.id, current.id),
          eq(poolChanges.status, status),
          eq(poolChanges[column], job.id),
        ),
      )
      .returning();
    if (!row) return false;
    await audit(tx, {
      actorUserId: null,
      action: `change.${outcome.status}`,
      objectType: "pool_change",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id, error },
    });
    if (outcome.status === "superseded") {
      await tell(tx, clock, row, "change_superseded");
    }
    return true;
  });
}

/**
 * Reads what a reverted job of a change said, which no handler sees (a handler
 * runs only for a confirmed job), and leaves the change where it can go on:
 *
 * - `proposeChange` reverted: `rejected`, with the governance's error as `last_error`.
 * - `executeChange` reverted with `StaleChange` (a recovery replaced the
 *   signers): `superseded`, and the signers are told. Because it was too early
 *   or the pool was paused: back to `pending`, for the sweeper to queue again.
 *   For any other reason (a mined revert, a name not listed): back to
 *   `pending` the same way, but the third such revert in a row makes it
 *   `rejected`, with the error kept.
 * - `cancelChange` reverted: back to `pending`; the next cancellation is
 *   queued under a key of its own.
 *
 * A change that fails to settle is logged and does not stop the others.
 * Returns how many changes moved.
 */
export async function settleRevertedChanges(
  deps: Pick<SweepDeps, "db" | "clock">,
): Promise<number> {
  const stuck = await deps.db
    .select({ change: poolChanges, job: relayerJobs })
    .from(poolChanges)
    .innerJoin(
      relayerJobs,
      sql`${relayerJobs.id} = case ${poolChanges.status} when 'proposing' then ${poolChanges.proposeJobId} when 'cancelling' then ${poolChanges.cancelJobId} else ${poolChanges.executeJobId} end`,
    )
    .where(
      and(
        inArray(poolChanges.status, ["proposing", "executing", "cancelling"]),
        eq(relayerJobs.status, "reverted"),
      ),
    );
  let moved = 0;
  for (const item of stuck) {
    try {
      if (await settleStuckChange(deps, item)) moved += 1;
    } catch (error) {
      logFailure("change_settle_failed", item.change.id, error);
    }
  }
  return moved;
}

/**
 * Whether a payout in flight would be hurt by the change running now. The
 * off-ramp is read by the burn that follows an execution, and the withdrawal
 * account by the execution itself: a change that lands in between would
 * strand the tokens, or pay the wrong account.
 */
async function payoutInFlight(
  deps: Pick<SweepDeps, "db">,
  change: ChangeRow,
): Promise<boolean> {
  const busy =
    change.kind === "SetOffRamp"
      ? ["executing", "paying_out"]
      : change.kind === "SetWithdrawalAccount"
        ? ["executing"]
        : [];
  if (busy.length === 0) return false;
  const [found] = await deps.db
    .select({ id: withdrawals.id })
    .from(withdrawals)
    .where(
      and(
        eq(withdrawals.koperasiId, change.koperasiId),
        inArray(withdrawals.status, busy as ("executing" | "paying_out")[]),
      ),
    )
    .limit(1);
  return found !== undefined;
}

/**
 * Queues `executeChange` for each `pending` change the chain's own clock says
 * the governance lets run now, unless its pool is paused (the call would
 * revert), or a payout of the koperasi is in flight that the change would
 * hurt (a change of the off-ramp waits for a withdrawal being executed or
 * paid out, a change of the withdrawal account for one being executed). The
 * change is `executing`; running again queues nothing twice: the key is the
 * change's, and a call that reverted and was undone gets a key of its own
 * from the job it follows. Returns how many were queued.
 */
export async function executeDueChanges(deps: SweepDeps): Promise<number> {
  const { db, client } = deps;
  const waiting = await db
    .select({
      change: poolChanges,
      pool: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(poolChanges)
    .innerJoin(koperasi, eq(koperasi.id, poolChanges.koperasiId))
    .where(eq(poolChanges.status, "pending"));
  // Nothing waits: no need to ask the chain what time it is.
  if (waiting.length === 0) return 0;
  const { timestamp } = await client.getBlock({ blockTag: "latest" });
  const chainNowMs = Number(timestamp) * 1000;
  const paused = new Map<string, boolean>();
  let queued = 0;
  for (const { change, pool, governance } of waiting) {
    if (!pool || !governance) continue;
    if (!change.executableAt || change.executableAt.getTime() > chainNowMs) {
      continue;
    }
    if (!paused.has(pool)) {
      paused.set(
        pool,
        await client.readContract({
          address: getAddress(pool),
          abi: koperasiPoolAbi,
          functionName: "paused",
        }),
      );
    }
    if (paused.get(pool)) continue;
    if (await payoutInFlight(deps, change)) continue;
    const moved = await db.transaction(async (tx) => {
      await tx.execute(changeLockOf(change.id));
      const [current] = await tx
        .select()
        .from(poolChanges)
        .where(eq(poolChanges.id, change.id));
      if (current?.status !== "pending" || !current.changeId) return false;
      const job = await enqueue(tx, {
        kind: "executeChange",
        // A call that reverted and was undone queues a new one, under the key of the one it follows.
        idempotencyKey: current.executeJobId
          ? `change-exec:${current.id}:${current.executeJobId}`
          : `change-exec:${current.id}`,
        sender: "relayer",
        address: getAddress(governance),
        abi: "governance",
        functionName: "executeChange",
        args: [current.changeId],
        koperasiId: current.koperasiId,
      });
      await tx
        .update(poolChanges)
        .set({
          status: "executing",
          executeJobId: job.id,
          lastError: null,
          updatedAt: sql`now()`,
        })
        .where(eq(poolChanges.id, current.id));
      return true;
    });
    if (moved) queued += 1;
  }
  return queued;
}
