import {
  fromUnits,
  koperasiPoolAbi,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
  zeroHash,
} from "viem";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import {
  koperasi,
  poolSignedApprovals,
  relayerJobs,
  withdrawals,
} from "../db/schema";
import { ApiError } from "../errors";
import {
  type FiatBridge,
  payoutRefOf,
  withdrawalBurnRefOf,
} from "../fiat/bridge";
import type { JobHandler } from "../relayer/handlers";
import { enqueue, type JobRow } from "../relayer/jobs";
import { emitted } from "../util/receipt-events";
import { DAY_MS } from "../util/time";
import { lower } from "../util/values";
import { audit } from "./audit";
import { notifyPoolSigners, type PoolNotificationKind } from "./notifier";
import {
  completeSignatures,
  consumeSignatures,
  type PoolApprovalContext,
  type PoolSignedApprovalRow,
  preparePoolApproval,
  signPoolApproval,
} from "./pool-approvals";
import { poolOf, requireNotPaused } from "./pool-gate";

export type WithdrawalRow = typeof withdrawals.$inferSelect;

/** The role a signer takes in the request of a withdrawal. */
export type WithdrawalRole = "manager" | "supervisor";

/** The `subject` and `paramsHash` of a pool approval, as the typed data holds them. */
export interface ApprovalSpec {
  subjectHex: Hex;
  paramsHash: Hex;
}

/**
 * What the manager and the supervisor sign to request a withdrawal: the
 * withdrawal's id on chain, and a hash of its amount (in token units) and the
 * withdrawal account the pool held when it was asked for. Built from the
 * stored row, never from a request.
 */
export function withdrawalApproval(
  row: Pick<WithdrawalRow, "payoutRef" | "amount" | "accountRef">,
): ApprovalSpec {
  return {
    subjectHex: row.payoutRef as Hex,
    paramsHash: keccak256(
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "bytes32" }],
        [toUnits(row.amount), row.accountRef as Hex],
      ),
    ),
  };
}

/** What a signer signs to cancel a withdrawal: its id on chain, and no parameters. */
export function cancelWithdrawalApproval(
  row: Pick<WithdrawalRow, "payoutRef">,
): ApprovalSpec {
  return { subjectHex: row.payoutRef as Hex, paramsHash: zeroHash };
}

const rupiah = (amount: number): string =>
  `Rp${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;

/** Digits only in a day count: the simulated day a notice is written on, `YYYY-MM-DD`. */
const simDayOf = (clock: Clock): string =>
  new Date(Math.floor(clock.nowMs() / DAY_MS) * DAY_MS)
    .toISOString()
    .slice(0, 10);

const lockOf = (id: string): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`withdrawal:${id}`}))`;

/** The pool's idle cash and its current withdrawal account, as the chain says now. */
async function poolFacts(
  ctx: Pick<PoolApprovalContext, "db" | "client">,
  koperasiId: string,
): Promise<{ idleCash: number; accountRef: Hex }> {
  const { pool, governance } = await poolOf(ctx.db, koperasiId);
  const [idle, accountRef] = await Promise.all([
    ctx.client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "idleCash",
    }),
    ctx.client.readContract({
      address: governance,
      abi: poolGovernanceAbi,
      functionName: "withdrawalAccountRef",
    }),
  ]);
  return { idleCash: fromUnits(idle), accountRef };
}

/** 409 `WITHDRAWAL_EXCEEDS_IDLE_CASH` unless `amount` is a positive whole number of rupiah the pool holds idle. */
function requireWithinIdleCash(amount: number, idleCash: number): void {
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > idleCash) {
    throw new ApiError(409, "WITHDRAWAL_EXCEEDS_IDLE_CASH");
  }
}

/**
 * Starts a withdrawal of `amount` rupiah (`signing`): the pool must exist and
 * not be paused, and hold that much idle cash now. The withdrawal account the
 * pool holds is kept on the row, and is what the signers sign.
 */
export async function createWithdrawal(
  ctx: PoolApprovalContext,
  input: { koperasiId: string; userId: string; amount: number },
): Promise<WithdrawalRow> {
  await requireNotPaused(ctx, input.koperasiId);
  const facts = await poolFacts(ctx, input.koperasiId);
  requireWithinIdleCash(input.amount, facts.idleCash);
  const id = crypto.randomUUID();
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(withdrawals)
      .values({
        id,
        koperasiId: input.koperasiId,
        amount: input.amount,
        payoutRef: payoutRefOf(id),
        accountRef: facts.accountRef,
        requestedBy: input.userId,
      })
      .returning();
    if (!row) throw new Error("withdrawal insert returned no row");
    await audit(tx, {
      actorUserId: input.userId,
      action: "withdrawal.created",
      objectType: "withdrawal",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, amount: row.amount },
    });
    return row;
  });
}

/** 409 `INVALID_STATUS` unless the withdrawal is in one of `statuses`. */
function requireStatus(
  row: WithdrawalRow,
  statuses: readonly WithdrawalRow["status"][],
): void {
  if (!statuses.includes(row.status)) throw new ApiError(409, "INVALID_STATUS");
}

/** The pool call that asks for the withdrawal, with the signatures of its manager and supervisor. */
const approvalArg = (row: PoolSignedApprovalRow) => ({
  signer: getAddress(row.signerAddress),
  nonce: BigInt(row.nonce),
  deadline: BigInt(Math.floor(row.deadline.getTime() / 1000)),
  signature: row.signature as Hex,
});

/** What the pool must still allow for a request to be queued: not paused, and the cash there. */
async function requireRequestable(
  ctx: PoolApprovalContext,
  row: WithdrawalRow,
): Promise<void> {
  await requireNotPaused(ctx, row.koperasiId);
  requireWithinIdleCash(
    row.amount,
    (await poolFacts(ctx, row.koperasiId)).idleCash,
  );
}

/** What the manager or the supervisor is asked to sign to request the withdrawal. */
export async function prepareWithdrawal(
  ctx: PoolApprovalContext,
  input: { withdrawal: WithdrawalRow; userId: string; role: WithdrawalRole },
): ReturnType<typeof preparePoolApproval> {
  const { withdrawal } = input;
  requireStatus(withdrawal, ["signing"]);
  await requireRequestable(ctx, withdrawal);
  return preparePoolApproval(ctx, {
    koperasiId: withdrawal.koperasiId,
    userId: input.userId,
    subjectKind: "withdrawal",
    subjectId: withdrawal.id,
    action: "Withdraw",
    ...withdrawalApproval(withdrawal),
    requiredRole: input.role,
    summary: `Setujui penarikan kas ${rupiah(withdrawal.amount)} dari koperasi ke rekening koperasi. Penarikan baru berjalan setelah masa tunda, dan bisa dibatalkan sebelum itu.`,
  });
}

/**
 * Keeps the signature of the manager or the supervisor. When both are in, the
 * pool's `requestWithdrawal` is queued in the same transaction that marks the
 * signatures as carried by it, and the withdrawal is `requesting`. Pause and
 * idle cash are read again right before: 409 `POOL_PAUSED` and
 * 409 `WITHDRAWAL_EXCEEDS_IDLE_CASH` for a request the pool would refuse.
 */
export async function signWithdrawal(
  ctx: PoolApprovalContext,
  input: {
    withdrawal: WithdrawalRow;
    userId: string;
    role: WithdrawalRole;
    nonce: string;
    signature: string;
  },
): Promise<{ jobId: string | null }> {
  const { withdrawal } = input;
  requireStatus(withdrawal, ["signing"]);
  // Before the signature is taken, so a signer is not left holding one the pool cannot use.
  await requireRequestable(ctx, withdrawal);
  await signPoolApproval(ctx, {
    koperasiId: withdrawal.koperasiId,
    userId: input.userId,
    subjectKind: "withdrawal",
    subjectId: withdrawal.id,
    action: "Withdraw",
    ...withdrawalApproval(withdrawal),
    requiredRole: input.role,
    nonce: input.nonce,
    signature: input.signature,
  });
  return queueRequest(ctx, withdrawal.id);
}

/** Queues `requestWithdrawal` once both signatures are live; `jobId` is null while one is missing. */
async function queueRequest(
  ctx: PoolApprovalContext,
  id: string,
): Promise<{ jobId: string | null }> {
  const [row] = await ctx.db
    .select()
    .from(withdrawals)
    .where(eq(withdrawals.id, id));
  if (!row) throw new Error("withdrawal vanished");
  if (!(await completeSignatures(ctx.db, ctx.clock, id, "Withdraw"))) {
    return { jobId: null };
  }
  await requireRequestable(ctx, row);
  const { pool } = await poolOf(ctx.db, row.koperasiId);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(id));
    const [current] = await tx
      .select({
        status: withdrawals.status,
        requestJobId: withdrawals.requestJobId,
      })
      .from(withdrawals)
      .where(eq(withdrawals.id, id));
    // The other signer's request got here first and queued it: that is the job.
    if (current?.status !== "signing") {
      return { jobId: current?.requestJobId ?? null };
    }
    const signatures = await completeSignatures(tx, ctx.clock, id, "Withdraw");
    if (!signatures) return { jobId: null };
    const job = await enqueue(tx, {
      kind: "requestWithdrawal",
      idempotencyKey: `withdraw-req:${id}`,
      sender: "relayer",
      address: pool,
      abi: "koperasiPool",
      functionName: "requestWithdrawal",
      args: [toUnits(row.amount), row.payoutRef, signatures.map(approvalArg)],
      koperasiId: row.koperasiId,
    });
    await consumeSignatures(
      tx,
      signatures.map((signature) => signature.id),
      job.id,
    );
    await tx
      .update(withdrawals)
      .set({
        status: "requesting",
        requestJobId: job.id,
        updatedAt: sql`now()`,
      })
      .where(eq(withdrawals.id, id));
    await audit(tx, {
      actorUserId: null,
      action: "withdrawal.requesting",
      objectType: "withdrawal",
      objectId: id,
      meta: { koperasiId: row.koperasiId, jobId: job.id },
    });
    return { jobId: job.id };
  });
}

/** What a signer is asked to sign to cancel a withdrawal that waits, or is blocked. */
export async function prepareCancel(
  ctx: PoolApprovalContext,
  input: { withdrawal: WithdrawalRow; userId: string },
): ReturnType<typeof preparePoolApproval> {
  const { withdrawal } = input;
  requireStatus(withdrawal, ["pending", "blocked"]);
  return preparePoolApproval(ctx, {
    koperasiId: withdrawal.koperasiId,
    userId: input.userId,
    subjectKind: "withdrawal",
    subjectId: withdrawal.id,
    action: "CancelWithdrawal",
    ...cancelWithdrawalApproval(withdrawal),
    requiredRole: "any_signer",
    summary: `Batalkan penarikan kas ${rupiah(withdrawal.amount)}. Uangnya kembali menjadi kas koperasi yang bisa dipinjamkan.`,
  });
}

/**
 * Keeps the signature of any one signer and queues the pool's
 * `cancelWithdrawal` with it, in the transaction that marks the signature as
 * carried: the withdrawal is `cancelling`. Not pause-gated: a cancellation
 * only returns cash to the pool.
 */
export async function signCancel(
  ctx: PoolApprovalContext,
  input: {
    withdrawal: WithdrawalRow;
    userId: string;
    nonce: string;
    signature: string;
  },
): Promise<{ jobId: string }> {
  const { withdrawal } = input;
  requireStatus(withdrawal, ["pending", "blocked"]);
  const { approval } = await signPoolApproval(ctx, {
    koperasiId: withdrawal.koperasiId,
    userId: input.userId,
    subjectKind: "withdrawal",
    subjectId: withdrawal.id,
    action: "CancelWithdrawal",
    ...cancelWithdrawalApproval(withdrawal),
    requiredRole: "any_signer",
    nonce: input.nonce,
    signature: input.signature,
  });
  const { pool } = await poolOf(ctx.db, withdrawal.koperasiId);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(withdrawal.id));
    // Only while it still waits: the sweeper may have taken it to execution since.
    const [moved] = await tx
      .update(withdrawals)
      .set({ status: "cancelling", updatedAt: sql`now()` })
      .where(
        and(
          eq(withdrawals.id, withdrawal.id),
          inArray(withdrawals.status, ["pending", "blocked"]),
        ),
      )
      .returning({ id: withdrawals.id });
    if (!moved) throw new ApiError(409, "INVALID_STATUS");
    const job = await enqueue(tx, {
      kind: "cancelWithdrawal",
      idempotencyKey: `withdraw-cancel:${withdrawal.id}`,
      sender: "relayer",
      address: pool,
      abi: "koperasiPool",
      functionName: "cancelWithdrawal",
      args: [withdrawal.payoutRef, approvalArg(approval)],
      koperasiId: withdrawal.koperasiId,
    });
    await consumeSignatures(tx, [approval.id], job.id);
    await tx
      .update(withdrawals)
      .set({ cancelJobId: job.id })
      .where(eq(withdrawals.id, withdrawal.id));
    await audit(tx, {
      actorUserId: input.userId,
      action: "withdrawal.cancelling",
      objectType: "withdrawal",
      objectId: withdrawal.id,
      meta: { koperasiId: withdrawal.koperasiId, jobId: job.id },
    });
    return { jobId: job.id };
  });
}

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

async function tell(
  tx: Db,
  clock: Clock,
  row: WithdrawalRow,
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

/** How a signer of the withdrawal stands: a signature of its action was given, or is still to come. */
export type SigningState = "signed" | "pending";

export interface SigningView {
  manager: SigningState;
  supervisor: SigningState;
  /** A signer has signed the cancellation. */
  cancel: SigningState;
}

/** Who has signed what for the withdrawals `ids` (a signature counts once given, whether or not a job carries it yet). */
export async function signingOf(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, SigningView>> {
  const view = new Map<string, SigningView>(
    ids.map((id) => [
      id,
      { manager: "pending", supervisor: "pending", cancel: "pending" },
    ]),
  );
  if (ids.length === 0) return view;
  const rows = await db
    .select({
      subjectId: poolSignedApprovals.subjectId,
      action: poolSignedApprovals.action,
      role: poolSignedApprovals.signerRole,
    })
    .from(poolSignedApprovals)
    .where(inArray(poolSignedApprovals.subjectId, [...ids]));
  for (const row of rows) {
    const entry = view.get(row.subjectId);
    if (!entry) continue;
    if (row.action === "CancelWithdrawal") entry.cancel = "signed";
    else if (row.role === "manager") entry.manager = "signed";
    else if (row.role === "supervisor") entry.supervisor = "signed";
  }
  return view;
}

/** The most withdrawals a list answers with. */
export const WITHDRAWAL_PAGE = 100;

/** A koperasi's withdrawals, the newest first. */
export function listWithdrawals(
  db: Db,
  koperasiId: string,
): Promise<WithdrawalRow[]> {
  return db
    .select()
    .from(withdrawals)
    .where(eq(withdrawals.koperasiId, koperasiId))
    .orderBy(desc(withdrawals.createdAt), desc(withdrawals.id))
    .limit(WITHDRAWAL_PAGE);
}
