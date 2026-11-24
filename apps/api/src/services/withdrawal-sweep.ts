import { koperasiPoolAbi } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress, type Hex, type PublicClient } from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { koperasi, relayerJobs, withdrawals } from "../db/schema";
import { ApiError } from "../errors";
import { enqueue, type JobRow } from "../relayer/jobs";
import { audit } from "./audit";
import { logFailure } from "./log-failure";
import { changeExecuting } from "./pool-changes";
import { tell } from "./withdrawal-handlers";
import {
  lockOf,
  payoutLockOf,
  queueRequest,
  type WithdrawalRow,
} from "./withdrawals";

/** The pool's reverts that mean the withdrawal itself can no longer be executed: it can only be cancelled. */
const BLOCKING_REVERTS: readonly string[] = [
  "WithdrawalAccountChanged",
  "WithdrawalOffRampChanged",
];
/** The reverts that only say "not now": the same call is queued again. */
const RETRY_REVERTS: readonly string[] = ["WithdrawalNotReady", "Paused"];

/** What a sweep asks of the chain, each answer read once and shared by the steps. */
export interface SweepReads {
  /** The latest block's time, which is the pool's own clock (epoch ms). */
  chainNowMs(): Promise<number>;
  /** Whether a pool is paused. */
  paused(pool: string): Promise<boolean>;
}

/** Reads that remember their answers: the chain is asked once per sweep for the time, and once per pool for its pause. */
export function sweepReads(client: PublicClient): SweepReads {
  let now: Promise<number> | undefined;
  const paused = new Map<string, Promise<boolean>>();
  return {
    chainNowMs() {
      now ??= client
        .getBlock({ blockTag: "latest" })
        .then(({ timestamp }) => Number(timestamp) * 1000);
      return now;
    },
    paused(pool) {
      let known = paused.get(pool);
      if (!known) {
        known = client.readContract({
          address: getAddress(pool),
          abi: koperasiPoolAbi,
          functionName: "paused",
        });
        paused.set(pool, known);
      }
      return known;
    },
  };
}

export interface SweepDeps {
  db: Db;
  client: PublicClient;
  clock: Clock;
  /** The reads of one sweep, shared by its steps; a step called alone reads for itself. */
  reads?: SweepReads;
}

/** `WithdrawalState.Executed` and `.Cancelled` of the pool. */
const WITHDRAWAL_EXECUTED = 2;
const WITHDRAWAL_CANCELLED = 3;

/**
 * `last_error` of a withdrawal being cancelled that the pool already executed:
 * the execution's own job settles it, and this mark keeps the sweep from asking
 * the chain about it again every run.
 */
export const EXECUTED_ON_CHAIN = "ExecutedOnChain";

/** Executions that revert in a row, for no reason the pool names, before the withdrawal is blocked. */
export const MAX_EXECUTE_REVERTS = 3;

/**
 * Where a reverted job leaves its withdrawal, and what its count of unnamed
 * execution reverts becomes. Undefined for a withdrawal that moves nowhere.
 */
function outcomeOf(
  withdrawal: WithdrawalRow,
  reason: string,
  chainState: number | undefined,
): { status: WithdrawalRow["status"]; executeReverts: number } | undefined {
  switch (withdrawal.status) {
    case "requesting":
      return { status: "rejected", executeReverts: withdrawal.executeReverts };
    case "cancelling":
      // The pool says there was nothing left to cancel: it was cancelled already, or it went through.
      if (chainState === WITHDRAWAL_CANCELLED) {
        return {
          status: "cancelled",
          executeReverts: withdrawal.executeReverts,
        };
      }
      // Executed on chain: the execution's own job tells the rest.
      if (chainState === WITHDRAWAL_EXECUTED) return undefined;
      // The cancellation did not happen: the withdrawal is what it was, and can be cancelled again.
      return {
        status:
          withdrawal.statusBeforeCancel === "blocked" ? "blocked" : "pending",
        executeReverts: withdrawal.executeReverts,
      };
    case "executing": {
      if (BLOCKING_REVERTS.includes(reason)) {
        return { status: "blocked", executeReverts: withdrawal.executeReverts };
      }
      // Not now: it is queued again, and the run of unexplained reverts starts over.
      if (RETRY_REVERTS.includes(reason)) {
        return { status: "pending", executeReverts: 0 };
      }
      const reverts = withdrawal.executeReverts + 1;
      return {
        status: reverts >= MAX_EXECUTE_REVERTS ? "blocked" : "pending",
        executeReverts: reverts,
      };
    }
    default:
      return undefined;
  }
}

/** The job column that holds the call a withdrawal in `status` is waiting on. */
const WAITING_JOB = {
  requesting: "requestJobId",
  executing: "executeJobId",
  cancelling: "cancelJobId",
} as const;

/** A withdrawal waiting on a call, and that call, as they were read together. */
export interface StuckWithdrawal {
  withdrawal: WithdrawalRow;
  job: JobRow;
}

/**
 * Settles one withdrawal against its reverted job. `stuck` is a snapshot that
 * may be old: under the withdrawal's lock the row is read again, and nothing
 * changes unless it is still in the same status and still waits on that very
 * job (a retry or a cancellation may have moved it on since). The count of
 * unnamed execution reverts is taken from the locked row. Returns whether the
 * withdrawal changed.
 */
export async function settleStuckWithdrawal(
  deps: Pick<SweepDeps, "db" | "clock" | "client">,
  stuck: StuckWithdrawal,
): Promise<boolean> {
  const { db, clock, client } = deps;
  const { job } = stuck;
  const status = stuck.withdrawal.status;
  if (
    status !== "requesting" &&
    status !== "executing" &&
    status !== "cancelling"
  ) {
    return false;
  }
  const column = WAITING_JOB[status];
  const error = job.lastError ?? "";
  // Seen to be executed on chain already: nothing to ask again.
  if (
    status === "cancelling" &&
    error === "WithdrawalNotPending" &&
    stuck.withdrawal.lastError === EXECUTED_ON_CHAIN
  ) {
    return false;
  }
  // Asked before the transaction, which must not wait on the chain.
  const chainState =
    status === "cancelling" && error === "WithdrawalNotPending"
      ? Number(
          (
            await client.readContract({
              address: getAddress(job.toAddress),
              abi: koperasiPoolAbi,
              functionName: "getWithdrawal",
              args: [stuck.withdrawal.payoutRef as Hex],
            })
          )[3],
        )
      : undefined;
  return db.transaction(async (tx) => {
    await tx.execute(lockOf(stuck.withdrawal.id));
    const [current] = await tx
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.id, stuck.withdrawal.id));
    if (current?.status !== status || current[column] !== job.id) return false;
    if (chainState === WITHDRAWAL_EXECUTED) {
      // The cancellation lost to the execution: that job tells the rest. Marked once, loudly.
      await tx
        .update(withdrawals)
        .set({ lastError: EXECUTED_ON_CHAIN, updatedAt: sql`now()` })
        .where(
          and(
            eq(withdrawals.id, current.id),
            eq(withdrawals.status, status),
            eq(withdrawals[column], job.id),
          ),
        );
      logFailure(
        "withdrawal_executed_on_chain_while_cancelling",
        { kind: "withdrawal", id: current.id },
        new Error(EXECUTED_ON_CHAIN),
        "error",
      );
      return false;
    }
    const outcome = outcomeOf(current, error, chainState);
    if (!outcome) return false;
    const [row] = await tx
      .update(withdrawals)
      .set({
        status: outcome.status,
        executeReverts: outcome.executeReverts,
        statusBeforeCancel: null,
        lastError: error || null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(withdrawals.id, current.id),
          eq(withdrawals.status, status),
          eq(withdrawals[column], job.id),
        ),
      )
      .returning();
    if (!row) return false;
    await audit(tx, {
      actorUserId: null,
      action: `withdrawal.${outcome.status}`,
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id, error },
    });
    if (outcome.status === "blocked" && status === "executing") {
      await tell(tx, clock, row, "withdrawal_blocked");
    }
    if (outcome.status === "cancelled") {
      await tell(tx, clock, row, "withdrawal_cancelled", {
        amount: row.amount,
      });
    }
    return true;
  });
}

/**
 * Reads what a reverted job of a withdrawal said, which no handler sees (a
 * handler runs only for a confirmed job), and leaves the withdrawal where it
 * can go on:
 *
 * - `requestWithdrawal` reverted: `rejected`, with the pool's error as `last_error`.
 * - `executeWithdrawal` reverted because the withdrawal account or the
 *   off-ramp changed: `blocked` (only a cancellation can end it). Because it
 *   was too early or the pool was paused: back to `pending`, for the sweeper to
 *   queue again. For any other reason (a mined revert, a name not listed): back
 *   to `pending` the same way, but the third such revert in a row makes it
 *   `blocked`, with the error kept, so that it can be cancelled.
 * - `cancelWithdrawal` reverted: back to the status it had (`pending` or
 *   `blocked`); the next cancellation is queued under a key of its own. When
 *   the pool says `WithdrawalNotPending`, its own state decides: cancelled
 *   already (`cancelled`), executed (left to the execution's job), else as above.
 *
 * A withdrawal that fails to settle is logged and does not stop the others.
 * Returns how many withdrawals changed.
 */
export async function settleRevertedWithdrawals(
  deps: Pick<SweepDeps, "db" | "clock" | "client">,
): Promise<number> {
  const stuck = await deps.db
    .select({ withdrawal: withdrawals, job: relayerJobs })
    .from(withdrawals)
    .innerJoin(
      relayerJobs,
      sql`${relayerJobs.id} = case ${withdrawals.status} when 'requesting' then ${withdrawals.requestJobId} when 'cancelling' then ${withdrawals.cancelJobId} else ${withdrawals.executeJobId} end`,
    )
    .where(
      and(
        inArray(withdrawals.status, ["requesting", "executing", "cancelling"]),
        eq(relayerJobs.status, "reverted"),
      ),
    );
  let changed = 0;
  for (const item of stuck) {
    try {
      if (await settleStuckWithdrawal(deps, item)) changed += 1;
    } catch (error) {
      logFailure(
        "withdrawal_settle_failed",
        { kind: "withdrawal", id: item.withdrawal.id },
        error,
      );
    }
  }
  return changed;
}

/**
 * Queues the `requestWithdrawal` of each `signing` withdrawal that holds both
 * signatures, live: a pause that came between its last signature and the
 * queueing left it there. A paused pool, or one without the cash now, is left
 * for a later run. Returns how many were queued.
 */
export async function requeueSignedRequests(deps: SweepDeps): Promise<number> {
  const { db } = deps;
  const waiting = await db
    .select({ withdrawal: withdrawals, pool: koperasi.poolAddress })
    .from(withdrawals)
    .innerJoin(koperasi, eq(koperasi.id, withdrawals.koperasiId))
    .where(eq(withdrawals.status, "signing"));
  let queued = 0;
  for (const { withdrawal, pool } of waiting) {
    if (!pool) continue;
    try {
      const { jobId } = await queueRequest(deps, withdrawal, getAddress(pool));
      if (jobId) queued += 1;
    } catch (error) {
      // Paused, or the cash is not there: not now. Anything else is logged, and the rest go on.
      if (!(error instanceof ApiError && error.status === 409)) {
        logFailure(
          "withdrawal_requeue_failed",
          { kind: "withdrawal", id: withdrawal.id },
          error,
        );
      }
    }
  }
  return queued;
}

/**
 * Queues `executeWithdrawal` for each `pending` withdrawal the chain's own
 * clock says the pool lets run now, unless its pool is paused (the call would
 * revert). The withdrawal is `executing`; running again queues nothing twice:
 * the key is the withdrawal's, and a call that reverted only for being early
 * or paused gets a key of its own from the job it follows. Returns how many
 * were queued.
 */
export async function executeDueWithdrawals(deps: SweepDeps): Promise<number> {
  const { db } = deps;
  const reads = deps.reads ?? sweepReads(deps.client);
  const waiting = await db
    .select({ withdrawal: withdrawals, pool: koperasi.poolAddress })
    .from(withdrawals)
    .innerJoin(koperasi, eq(koperasi.id, withdrawals.koperasiId))
    .where(eq(withdrawals.status, "pending"));
  // Nothing waits: no need to ask the chain what time it is.
  if (waiting.length === 0) return 0;
  const chainNowMs = await reads.chainNowMs();
  const due = waiting.filter(
    ({ withdrawal }) =>
      withdrawal.executableAt !== null &&
      withdrawal.executableAt.getTime() <= chainNowMs,
  );
  let queued = 0;
  for (const { withdrawal, pool } of due) {
    if (!pool) continue;
    try {
      if (await queueExecution(deps, reads, withdrawal, pool)) queued += 1;
    } catch (error) {
      // One withdrawal that cannot be queued does not stop the others: the next run tries again.
      logFailure(
        "withdrawal_execute_failed",
        { kind: "withdrawal", id: withdrawal.id },
        error,
      );
    }
  }
  return queued;
}

/** Queues the execution of one due withdrawal, unless its pool is paused or a change of the payout destination is being executed. */
async function queueExecution(
  deps: SweepDeps,
  reads: SweepReads,
  withdrawal: WithdrawalRow,
  pool: string,
): Promise<boolean> {
  if (await reads.paused(pool)) return false;
  return deps.db.transaction(async (tx) => {
    // Before the withdrawal's own lock, as the change sweep does.
    await tx.execute(payoutLockOf(withdrawal.koperasiId));
    await tx.execute(lockOf(withdrawal.id));
    const [current] = await tx
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.id, withdrawal.id));
    if (current?.status !== "pending") return false;
    // A change of where the cash goes is being executed: the execution waits for it, or the burn would miss.
    if (
      await changeExecuting(tx, withdrawal.koperasiId, [
        "SetOffRamp",
        "SetWithdrawalAccount",
      ])
    ) {
      return false;
    }
    const job = await enqueue(tx, {
      kind: "executeWithdrawal",
      // A call that reverted and was undone queues a new one, under the key of the one it follows.
      idempotencyKey: current.executeJobId
        ? `withdraw-exec:${current.id}:${current.executeJobId}`
        : `withdraw-exec:${current.id}`,
      sender: "relayer",
      address: getAddress(pool),
      abi: "koperasiPool",
      functionName: "executeWithdrawal",
      args: [current.payoutRef],
      koperasiId: current.koperasiId,
    });
    await tx
      .update(withdrawals)
      .set({
        status: "executing",
        executeJobId: job.id,
        lastError: null,
        updatedAt: sql`now()`,
      })
      .where(eq(withdrawals.id, current.id));
    return true;
  });
}
