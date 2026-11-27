import {
  floorRupiah,
  koperasiPoolAbi,
  poolGovernanceAbi,
  toUnits,
  WITHDRAWAL_PAGE,
} from "@lokartha/shared";
import { and, desc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  zeroHash,
} from "viem";
import type { Sender } from "../chain/config";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { poolSignedApprovals, relayerJobs, withdrawals } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { payoutRefOf, withdrawalBurnRefOf } from "../fiat/bridge";
import { type AbiRef, abiOf, decodeArgs, enqueue } from "../relayer/jobs";
import { DAY_MS } from "../util/time";
import { lower } from "../util/values";
import { audit } from "./audit";
import { notifyPoolSigners } from "./notifier";
import {
  type ApprovalSpec,
  approvalArg,
  completeSignatures,
  consumeSignatures,
  type PoolApprovalContext,
  preparePoolApproval,
  signPoolApproval,
} from "./pool-approvals";
import { poolOf } from "./pool-gate";

export type WithdrawalRow = typeof withdrawals.$inferSelect;

/** The role a signer takes in the request of a withdrawal. */
export type WithdrawalRole = "manager" | "supervisor";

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

export const rupiah = (amount: number): string =>
  `Rp${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;

/** Digits only in a day count: the simulated day a notice is written on, `YYYY-MM-DD`. */
export const simDayOf = (clock: Clock): string =>
  new Date(Math.floor(clock.nowMs() / DAY_MS) * DAY_MS)
    .toISOString()
    .slice(0, 10);

export const lockOf = (id: string): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`withdrawal:${id}`}))`;

/**
 * Held while a koperasi's payout destination changes or a withdrawal is sent
 * on: the sweeper takes it before it queues an execution of either, so the two
 * never pass each other.
 */
export const payoutLockOf = (koperasiId: string): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`payout:${koperasiId}`}))`;

/** What the chain says of a koperasi's pool now. */
interface PoolState {
  pool: Address;
  paused: boolean;
  /** Rupiah. */
  idleCash: number;
  /** The pool's current withdrawal account. */
  accountRef: Hex;
}

/** The pool of a koperasi, whether it is paused, its idle cash and its withdrawal account: one resolution, the reads together. */
async function readPool(
  ctx: Pick<PoolApprovalContext, "db" | "client">,
  koperasiId: string,
): Promise<PoolState> {
  const { pool, governance } = await poolOf(ctx.db, koperasiId);
  const [paused, idle, accountRef] = await Promise.all([
    ctx.client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "paused",
    }),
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
  return { pool, paused, idleCash: floorRupiah(idle), accountRef };
}

/** 409 `POOL_PAUSED`, then 409 `WITHDRAWAL_EXCEEDS_IDLE_CASH` when `amount` (whole rupiah, checked by the route) is more than the pool holds idle. */
function requireCash(
  state: Pick<PoolState, "paused" | "idleCash">,
  amount: number,
): void {
  if (state.paused) throw new ApiError(409, "POOL_PAUSED");
  if (amount > state.idleCash) {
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
  const facts = await readPool(ctx, input.koperasiId);
  requireCash(facts, input.amount);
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

/**
 * What the pool must allow for a request to be signed: not paused, the cash
 * there, and the withdrawal account the signers saw still the pool's (409
 * `STALE_DATA` when it changed: the withdrawal has to be asked for again).
 * Read once, with the pool's address for the caller to keep.
 */
async function requireRequestable(
  ctx: PoolApprovalContext,
  row: WithdrawalRow,
): Promise<Address> {
  const state = await readPool(ctx, row.koperasiId);
  requireCash(state, row.amount);
  if (lower(state.accountRef) !== lower(row.accountRef)) {
    throw new ApiError(409, "STALE_DATA");
  }
  return state.pool;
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
  const pool = await requireRequestable(ctx, withdrawal);
  const { approval } = await signPoolApproval(ctx, {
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
  // A discard may have come between the status read and the signature: the signature is void then.
  const dropped = await ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(withdrawal.id));
    const [current] = await tx
      .select({ status: withdrawals.status })
      .from(withdrawals)
      .where(eq(withdrawals.id, withdrawal.id));
    if (current?.status === "signing") return false;
    await tx
      .update(poolSignedApprovals)
      .set({ voidedAt: sql`now()` })
      .where(eq(poolSignedApprovals.id, approval.id));
    return true;
  });
  if (dropped) throw new ApiError(409, "INVALID_STATUS");
  return queueRequest(ctx, withdrawal, pool);
}

/**
 * Queues `requestWithdrawal` once both signatures are live; `jobId` is null
 * while one is missing. Pause and idle cash are read again right before the
 * transaction, since the signatures were taken some time ago.
 */
export async function queueRequest(
  ctx: Pick<PoolApprovalContext, "db" | "clock" | "client">,
  row: WithdrawalRow,
  pool: Address,
): Promise<{ jobId: string | null }> {
  const id = row.id;
  if (!(await completeSignatures(ctx.db, ctx.clock, id, "Withdraw"))) {
    return { jobId: null };
  }
  const [paused, idle] = await Promise.all([
    ctx.client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "paused",
    }),
    ctx.client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "idleCash",
    }),
  ]);
  requireCash({ paused, idleCash: floorRupiah(idle) }, row.amount);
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
  // Under the lock and before the signature is kept: a refused cancellation leaves none behind.
  await ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(withdrawal.id));
    const [current] = await tx
      .select({ status: withdrawals.status })
      .from(withdrawals)
      .where(eq(withdrawals.id, withdrawal.id));
    if (current?.status !== "pending" && current?.status !== "blocked") {
      throw new ApiError(409, "INVALID_STATUS");
    }
  });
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
    const [current] = await tx
      .select({
        status: withdrawals.status,
        cancelJobId: withdrawals.cancelJobId,
      })
      .from(withdrawals)
      .where(eq(withdrawals.id, withdrawal.id));
    if (current?.status !== "pending" && current?.status !== "blocked") {
      throw new ApiError(409, "INVALID_STATUS");
    }
    await tx
      .update(withdrawals)
      .set({
        status: "cancelling",
        statusBeforeCancel: current.status,
        updatedAt: sql`now()`,
      })
      .where(eq(withdrawals.id, withdrawal.id));
    const job = await enqueue(tx, {
      kind: "cancelWithdrawal",
      // A cancellation that reverted and was undone is queued again under the key of the one it follows.
      idempotencyKey: current.cancelJobId
        ? `withdraw-cancel:${withdrawal.id}:${current.cancelJobId}`
        : `withdraw-cancel:${withdrawal.id}`,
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

/**
 * Drops a withdrawal that is still being signed, for any signer of the
 * koperasi: nothing of it is on chain, so no call is made. Under the
 * withdrawal's lock, so a request being queued and a discard cannot both win:
 * 409 `INVALID_STATUS` unless it is `signing`. What was signed for it and no
 * job carries is marked void, the signers are told, and the discard is audited.
 */
export async function discardWithdrawal(
  ctx: Pick<PoolApprovalContext, "db" | "clock">,
  input: { withdrawal: WithdrawalRow; userId: string },
): Promise<{ id: string; status: "cancelled" }> {
  const { id } = input.withdrawal;
  return ctx.db.transaction(async (tx) => {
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
    if (!row) throw new ApiError(409, "INVALID_STATUS");
    await tx
      .update(poolSignedApprovals)
      .set({ voidedAt: sql`now()` })
      .where(
        and(
          eq(poolSignedApprovals.subjectId, id),
          isNull(poolSignedApprovals.consumedByJobId),
          isNull(poolSignedApprovals.voidedAt),
        ),
      );
    await audit(tx, {
      actorUserId: input.userId,
      action: "withdrawal.discarded",
      objectType: "withdrawal",
      objectId: id,
      meta: { koperasiId: row.koperasiId },
    });
    await notifyPoolSigners(tx, {
      koperasiId: row.koperasiId,
      kind: "withdrawal_cancelled",
      subjectId: id,
      simDay: simDayOf(ctx.clock),
      payload: { amount: row.amount },
    });
    return { id, status: "cancelled" };
  });
}

/** How a signer of the withdrawal stands: a signature of its action was given, or is still to come. */
export type SigningState = "signed" | "pending";

export interface SigningView {
  manager: SigningState;
  supervisor: SigningState;
  /** A signer has signed the cancellation. */
  cancel: SigningState;
}

/** Who has signed what for the withdrawals or changes `ids` (a signature counts once given, whether or not a job carries it yet). */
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
    if (row.action === "CancelWithdrawal" || row.action === "CancelChange") {
      entry.cancel = "signed";
    } else if (row.role === "manager") entry.manager = "signed";
    else if (row.role === "supervisor") entry.supervisor = "signed";
  }
  return view;
}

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

/**
 * Queues the burn of a withdrawal again after it reverted, for an admin who has
 * seen why (the revert is on the job). The same burn, from the same sender and
 * to the same off-ramp, under a reference and key of its own:
 * `withdraw-burn:<id>:<attempt>`. The withdrawal must be `paying_out` and its
 * latest burn `reverted`; anything else is 409 `INVALID_STATUS`.
 */
export async function retryWithdrawalBurn(
  db: Db,
  input: { withdrawalId: string; adminUserId: string },
): Promise<{ jobId: string }> {
  return db.transaction(async (tx) => {
    await tx.execute(lockOf(input.withdrawalId));
    const [row] = await tx
      .select({ withdrawal: withdrawals, burn: relayerJobs })
      .from(withdrawals)
      .leftJoin(relayerJobs, eq(relayerJobs.id, withdrawals.burnJobId))
      .where(eq(withdrawals.id, input.withdrawalId));
    if (!row) throw new NotFound();
    const { withdrawal, burn } = row;
    if (
      withdrawal.status !== "paying_out" ||
      burn?.status !== "reverted" ||
      burn.kind !== "burnFrom"
    ) {
      throw new ApiError(409, "INVALID_STATUS");
    }
    const attempts = await tx
      .select({ id: relayerJobs.id })
      .from(relayerJobs)
      .where(
        and(
          eq(relayerJobs.kind, "burnFrom"),
          like(relayerJobs.idempotencyKey, `withdraw-burn:${withdrawal.id}%`),
        ),
      );
    const attempt = attempts.length;
    const args = decodeArgs(abiOf(burn.abiRef), burn.functionName, burn.args);
    const retry = await enqueue(tx, {
      kind: "burnFrom",
      idempotencyKey: `withdraw-burn:${withdrawal.id}:${attempt}`,
      sender: burn.sender as Sender,
      address: burn.toAddress as Address,
      abi: burn.abiRef as AbiRef,
      functionName: burn.functionName,
      args: [
        args[0],
        args[1],
        args[2],
        withdrawalBurnRefOf(withdrawal.id, attempt),
      ],
      koperasiId: withdrawal.koperasiId,
    });
    await tx
      .update(withdrawals)
      .set({ burnJobId: retry.id, updatedAt: sql`now()` })
      .where(eq(withdrawals.id, withdrawal.id));
    await audit(tx, {
      actorUserId: input.adminUserId,
      action: "withdrawal.burn_retried",
      objectType: "withdrawal",
      objectId: withdrawal.id,
      meta: { koperasiId: withdrawal.koperasiId, jobId: retry.id, attempt },
    });
    return { jobId: retry.id };
  });
}
