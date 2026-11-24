import { toUnits } from "@lokartha/shared";
import { and, eq, sql } from "drizzle-orm";
import { type Address, getAddress } from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { koperasi, withdrawals } from "../db/schema";
import { type FiatBridge, withdrawalBurnRefOf } from "../fiat/bridge";
import type { JobHandler } from "../relayer/handlers";
import { enqueue, type JobRow } from "../relayer/jobs";
import { emitted } from "../util/receipt-events";
import { lower } from "../util/values";
import { audit } from "./audit";
import { notifyPoolSigners, type PoolNotificationKind } from "./notifier";
import { simDayOf, type WithdrawalRow } from "./withdrawals";

/** The withdrawal of a confirmed job, with the pool the job must have called. */
async function withdrawalOfJob(
  tx: Db,
  job: JobRow,
  column: "requestJobId" | "executeJobId" | "burnJobId" | "cancelJobId",
  status: WithdrawalRow["status"],
): Promise<WithdrawalRow & { pool: Address }> {
  const [row] = await tx
    .select({ withdrawal: withdrawals, pool: koperasi.poolAddress })
    .from(withdrawals)
    .innerJoin(koperasi, eq(koperasi.id, withdrawals.koperasiId))
    .where(eq(withdrawals[column], job.id));
  if (!row?.pool) throw new Error(`${job.kind} job has no withdrawal`);
  if (row.withdrawal.status !== status) {
    throw new Error(
      `${job.kind} confirmed for a withdrawal in ${row.withdrawal.status}`,
    );
  }
  return { ...row.withdrawal, pool: getAddress(row.pool) };
}

/** Moves the withdrawal from `from` to `to`; throws when it is not in `from` any more. */
async function moveWithdrawal(
  tx: Db,
  id: string,
  from: WithdrawalRow["status"],
  patch: Partial<typeof withdrawals.$inferInsert> & {
    status: WithdrawalRow["status"];
  },
): Promise<void> {
  const [moved] = await tx
    .update(withdrawals)
    .set({ ...patch, updatedAt: sql`now()` })
    .where(and(eq(withdrawals.id, id), eq(withdrawals.status, from)))
    .returning({ id: withdrawals.id });
  if (!moved) throw new Error(`withdrawal ${id} is not ${from}`);
}

export async function tell(
  tx: Db,
  clock: Clock,
  row: Pick<WithdrawalRow, "koperasiId" | "id">,
  kind: PoolNotificationKind,
  payload: { executableAt?: string; amount?: number } = {},
): Promise<void> {
  await notifyPoolSigners(tx, {
    koperasiId: row.koperasiId,
    kind,
    subjectId: row.id,
    simDay: simDayOf(clock),
    payload,
  });
}

/**
 * Runs when the pool's `requestWithdrawal` is confirmed: its own
 * `WithdrawalRequested` must name this withdrawal, its amount and its
 * withdrawal account. The withdrawal is then `pending` until the time the
 * event gives, and the signers are told.
 */
export const requestConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await withdrawalOfJob(tx, job, "requestJobId", "requesting");
    if (lower(job.toAddress) !== lower(row.pool)) {
      throw new Error("requestWithdrawal did not call the koperasi's pool");
    }
    const event = emitted(
      receipt,
      row.pool,
      "WithdrawalRequested",
      (args) =>
        lower(args.requestId) === lower(row.payoutRef) &&
        String(args.amount) === toUnits(row.amount).toString() &&
        lower(args.accountRef) === lower(row.accountRef),
    );
    if (!event) throw new Error("no matching WithdrawalRequested event");
    const executableAt = new Date(Number(event.executableAt) * 1000);
    await moveWithdrawal(tx, row.id, "requesting", {
      status: "pending",
      executableAt,
    });
    await audit(tx, {
      actorUserId: null,
      action: "withdrawal.requested",
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    await tell(tx, clock, row, "withdrawal_requested", {
      executableAt: executableAt.toISOString(),
      amount: row.amount,
    });
  };

/**
 * Runs when the pool's `executeWithdrawal` is confirmed: its own
 * `WithdrawalExecuted` must name this withdrawal and amount, and the off-ramp
 * it sent the tokens to. The withdrawal is `paying_out`, and the bridge is
 * told to burn what the off-ramp holds.
 */
export const executedConfirmed =
  (token: Address): JobHandler =>
  async (tx, job, receipt) => {
    const row = await withdrawalOfJob(tx, job, "executeJobId", "executing");
    if (lower(job.toAddress) !== lower(row.pool)) {
      throw new Error("executeWithdrawal did not call the koperasi's pool");
    }
    const units = toUnits(row.amount);
    const event = emitted(
      receipt,
      row.pool,
      "WithdrawalExecuted",
      (args) =>
        lower(args.requestId) === lower(row.payoutRef) &&
        String(args.amount) === units.toString() &&
        typeof args.offRamp === "string",
    );
    if (!event) throw new Error("no matching WithdrawalExecuted event");
    const burn = await enqueue(tx, {
      kind: "burnFrom",
      idempotencyKey: `withdraw-burn:${row.id}`,
      sender: "bridge",
      address: token,
      abi: "mockIdrx",
      functionName: "burnFrom",
      args: [
        row.pool,
        getAddress(String(event.offRamp)),
        units,
        withdrawalBurnRefOf(row.id),
      ],
      koperasiId: row.koperasiId,
    });
    await moveWithdrawal(tx, row.id, "executing", {
      status: "paying_out",
      burnJobId: burn.id,
    });
    await audit(tx, {
      actorUserId: null,
      action: "withdrawal.executed",
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id, burnJobId: burn.id },
    });
  };

/**
 * Runs when the bridge's burn of a withdrawal is confirmed: the koperasi's
 * account is credited, if and only if the fiat bridge finds the burn event of
 * this very job in its receipt. The withdrawal is then `paid`.
 */
export const withdrawalBurnConfirmed =
  (bridge: FiatBridge, clock: Clock): JobHandler =>
  async (tx, job) => {
    const row = await withdrawalOfJob(tx, job, "burnJobId", "paying_out");
    const ledger = await bridge.creditWithdrawal(tx, job.id);
    await moveWithdrawal(tx, row.id, "paying_out", { status: "paid" });
    await audit(tx, {
      actorUserId: null,
      action: "withdrawal.paid",
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, ledgerId: ledger.id, jobId: job.id },
    });
    await tell(tx, clock, row, "withdrawal_paid", { amount: row.amount });
  };

/**
 * Runs when the pool's `cancelWithdrawal` is confirmed: its own
 * `WithdrawalCancelled` must name this withdrawal. The withdrawal is
 * `cancelled`, and the signers are told.
 */
export const cancelConfirmed =
  (clock: Clock): JobHandler =>
  async (tx, job, receipt) => {
    const row = await withdrawalOfJob(tx, job, "cancelJobId", "cancelling");
    if (lower(job.toAddress) !== lower(row.pool)) {
      throw new Error("cancelWithdrawal did not call the koperasi's pool");
    }
    const event = emitted(
      receipt,
      row.pool,
      "WithdrawalCancelled",
      (args) => lower(args.requestId) === lower(row.payoutRef),
    );
    if (!event) throw new Error("no matching WithdrawalCancelled event");
    await moveWithdrawal(tx, row.id, "cancelling", { status: "cancelled" });
    await audit(tx, {
      actorUserId: null,
      action: "withdrawal.cancelled",
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    await tell(tx, clock, row, "withdrawal_cancelled", { amount: row.amount });
  };
