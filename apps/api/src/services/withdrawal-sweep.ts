import { koperasiPoolAbi } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress, type PublicClient } from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { koperasi, relayerJobs, withdrawals } from "../db/schema";
import { ApiError } from "../errors";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";
import { tell } from "./withdrawal-handlers";
import { lockOf, queueRequest, type WithdrawalRow } from "./withdrawals";

/** The pool's reverts that mean the withdrawal itself can no longer be executed: it can only be cancelled. */
const BLOCKING_REVERTS: readonly string[] = [
  "WithdrawalAccountChanged",
  "WithdrawalOffRampChanged",
];
/** The reverts that only say "not now": the same call is queued again. */
const RETRY_REVERTS: readonly string[] = ["WithdrawalNotReady", "Paused"];

export interface SweepDeps {
  db: Db;
  client: PublicClient;
  clock: Clock;
}

/** Executions that revert in a row, for no reason the pool names, before the withdrawal is blocked. */
export const MAX_EXECUTE_REVERTS = 3;

/**
 * Where a reverted job leaves its withdrawal, and what its count of unnamed
 * execution reverts becomes. Undefined for a withdrawal that moves nowhere.
 */
function outcomeOf(
  withdrawal: WithdrawalRow,
  reason: string,
): { status: WithdrawalRow["status"]; executeReverts: number } | undefined {
  switch (withdrawal.status) {
    case "requesting":
      return { status: "rejected", executeReverts: withdrawal.executeReverts };
    case "cancelling":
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
 *   `blocked`); the next cancellation is queued under a key of its own.
 *
 * Returns how many withdrawals changed.
 */
export async function settleRevertedWithdrawals(
  deps: Pick<SweepDeps, "db" | "clock">,
): Promise<number> {
  const { db, clock } = deps;
  const stuck = await db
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
  for (const { withdrawal, job } of stuck) {
    const error = job.lastError ?? "";
    const outcome = outcomeOf(withdrawal, error);
    if (!outcome) continue;
    const moved = await db.transaction(async (tx) => {
      await tx.execute(lockOf(withdrawal.id));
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
            eq(withdrawals.id, withdrawal.id),
            eq(withdrawals.status, withdrawal.status),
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
      if (outcome.status === "blocked" && withdrawal.status === "executing") {
        await tell(tx, clock, row, "withdrawal_blocked");
      }
      return true;
    });
    if (moved) changed += 1;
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
      // Paused, or the cash is not there: not now. Anything else is the step's to report.
      if (!(error instanceof ApiError && error.status === 409)) throw error;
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
  const { db, client } = deps;
  const waiting = await db
    .select({ withdrawal: withdrawals, pool: koperasi.poolAddress })
    .from(withdrawals)
    .innerJoin(koperasi, eq(koperasi.id, withdrawals.koperasiId))
    .where(eq(withdrawals.status, "pending"));
  // Nothing waits: no need to ask the chain what time it is.
  if (waiting.length === 0) return 0;
  const { timestamp } = await client.getBlock({ blockTag: "latest" });
  const chainNowMs = Number(timestamp) * 1000;
  const due = waiting.filter(
    ({ withdrawal }) =>
      withdrawal.executableAt !== null &&
      withdrawal.executableAt.getTime() <= chainNowMs,
  );
  const paused = new Map<string, boolean>();
  let queued = 0;
  for (const { withdrawal, pool } of due) {
    if (!pool) continue;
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
    const moved = await db.transaction(async (tx) => {
      await tx.execute(lockOf(withdrawal.id));
      const [current] = await tx
        .select()
        .from(withdrawals)
        .where(eq(withdrawals.id, withdrawal.id));
      if (current?.status !== "pending") return false;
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
    if (moved) queued += 1;
  }
  return queued;
}
