import { koperasiPoolAbi } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getAddress, type PublicClient } from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { koperasi, relayerJobs, withdrawals } from "../db/schema";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";
import { tell } from "./withdrawal-handlers";
import { lockOf, type WithdrawalRow } from "./withdrawals";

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

/**
 * Reads what a reverted job of a withdrawal said, which no handler sees (a
 * handler runs only for a confirmed job). A `requestWithdrawal` that reverted
 * makes the withdrawal `rejected`, with the pool's error as `last_error`. An
 * `executeWithdrawal` that reverted because the withdrawal account or the
 * off-ramp changed makes it `blocked` (only a cancellation can end it); one
 * that reverted because it was too early or the pool was paused sends it back
 * to `pending`, for the sweeper to queue again. Any other revert is left to
 * the job's own failure path. Returns how many withdrawals changed.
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
      sql`${relayerJobs.id} = case ${withdrawals.status} when 'requesting' then ${withdrawals.requestJobId} else ${withdrawals.executeJobId} end`,
    )
    .where(
      and(
        inArray(withdrawals.status, ["requesting", "executing"]),
        eq(relayerJobs.status, "reverted"),
      ),
    );
  let changed = 0;
  for (const { withdrawal, job } of stuck) {
    const error = job.lastError ?? "";
    const next: WithdrawalRow["status"] | undefined =
      withdrawal.status === "requesting"
        ? "rejected"
        : BLOCKING_REVERTS.includes(error)
          ? "blocked"
          : RETRY_REVERTS.includes(error)
            ? "pending"
            : undefined;
    if (!next) continue;
    const moved = await db.transaction(async (tx) => {
      await tx.execute(lockOf(withdrawal.id));
      const [row] = await tx
        .update(withdrawals)
        .set({ status: next, lastError: error || null, updatedAt: sql`now()` })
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
        action: `withdrawal.${next}`,
        objectType: "withdrawal",
        objectId: row.id,
        meta: { koperasiId: row.koperasiId, jobId: job.id, error },
      });
      if (next === "blocked") await tell(tx, clock, row, "withdrawal_blocked");
      return true;
    });
    if (moved) changed += 1;
  }
  return changed;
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
