import { poolGovernanceAbi } from "@lokartha/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  parseEventLogs,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroHash,
} from "viem";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  koperasiMembers,
  OPEN_RECOVERY_STATUSES,
  poolRecoveries,
  poolSignedApprovals,
  type RecoverySigners,
  users,
} from "../db/schema";
import { ApiError, InvalidRequest } from "../errors";
import { enqueue } from "../relayer/jobs";
import { lower } from "../util/values";
import { audit } from "./audit";
import { notifyPoolSigners, signersOf } from "./notifier";
import {
  approvalArg,
  consumeSignatures,
  type PoolApprovalContext,
  preparePoolApproval,
  signPoolApproval,
} from "./pool-approvals";
import { poolOf } from "./pool-gate";
import { simDayOf } from "./withdrawals";

export type RecoveryRow = typeof poolRecoveries.$inferSelect;

/** What a recovery needs to read of the chain and to sign with: the pool's governance, the clock and the keys. */
export interface RecoveryContext extends Omit<PoolApprovalContext, "config"> {
  config: Pick<ApiConfig, "chain">;
}

/** The most signers a role can have on chain (the contract's `MAX_SIGNERS_PER_ROLE`). */
export const MAX_SIGNERS_PER_ROLE = 10;

const GROUPS = {
  officers: "koperasi_officer",
  managers: "koperasi_manager",
  supervisors: "koperasi_supervisor",
} as const;

export const recoveryLockOf = (id: string): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`recovery:${id}`}))`;

/** The statuses a recovery is cancelled in: 409 `INVALID_STATUS` otherwise. */
function requirePending(row: RecoveryRow): void {
  if (row.status !== "pending") throw new ApiError(409, "INVALID_STATUS");
}

/** What the admin's wallet needs to send the `proposeRecovery` transaction. */
export interface RecoveryTransaction {
  to: Address;
  data: Hex;
  chainId: number;
  /** Plain Indonesian, for the person who confirms it in their wallet. */
  summary: string;
}

/**
 * The wallets of the users named for each role, in the order the call and the
 * stored users share (by wallet, so the same set is the same call). Every
 * user must be an active member of the koperasi with that role (400
 * `INVALID_REQUEST`, asked before anything is said of a wallet), hold a
 * bound wallet (422 `SIGNER_WALLET_MISSING`), and appear once in all (the
 * governance takes no address in two roles).
 */
async function resolveSigners(
  db: Db,
  koperasiId: string,
  group: RecoverySigners,
): Promise<{
  users: RecoverySigners;
  wallets: Record<keyof typeof GROUPS, Address[]>;
}> {
  const ids = Object.keys(GROUPS).flatMap(
    (name) => group[name as keyof typeof GROUPS],
  );
  if (new Set(ids).size !== ids.length) throw new InvalidRequest();
  const members = await db
    .select({
      userId: koperasiMembers.userId,
      role: koperasiMembers.role,
      wallet: users.walletAddress,
    })
    .from(koperasiMembers)
    .innerJoin(users, eq(users.id, koperasiMembers.userId))
    .where(
      and(
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(koperasiMembers.userId, ids),
      ),
    );
  const resolved = {
    users: { officers: [], managers: [], supervisors: [] } as RecoverySigners,
    wallets: { officers: [], managers: [], supervisors: [] } as Record<
      keyof typeof GROUPS,
      Address[]
    >,
  };
  const picked: {
    name: keyof typeof GROUPS;
    userId: string;
    wallet: string | null;
  }[] = [];
  for (const [name, role] of Object.entries(GROUPS)) {
    for (const userId of group[name as keyof typeof GROUPS]) {
      const member = members.find(
        (item) => item.userId === userId && item.role === role,
      );
      if (!member) throw new InvalidRequest();
      picked.push({
        name: name as keyof typeof GROUPS,
        userId,
        wallet: member.wallet,
      });
    }
  }
  if (picked.some((item) => item.wallet === null)) {
    throw new ApiError(422, "SIGNER_WALLET_MISSING");
  }
  const withWallet = picked.map((item) => ({
    ...item,
    wallet: getAddress(item.wallet as string),
  }));
  if (
    new Set(withWallet.map((item) => item.wallet)).size !== withWallet.length
  ) {
    throw new InvalidRequest();
  }
  withWallet.sort((a, b) => lower(a.wallet).localeCompare(lower(b.wallet)));
  for (const item of withWallet) {
    resolved.users[item.name].push(item.userId);
    resolved.wallets[item.name].push(item.wallet);
  }
  return resolved;
}

/** Refuses 409 `RECOVERY_PENDING` while the chain or the database holds a recovery that is open. */
async function requireNoOpenRecovery(
  ctx: Pick<RecoveryContext, "db" | "client">,
  koperasiId: string,
  governance: Address,
): Promise<void> {
  const [onChain] = await ctx.client.readContract({
    address: governance,
    abi: poolGovernanceAbi,
    functionName: "pendingRecovery",
  });
  if (onChain !== zeroHash) throw new ApiError(409, "RECOVERY_PENDING");
  const [open] = await ctx.db
    .select({ id: poolRecoveries.id })
    .from(poolRecoveries)
    .where(
      and(
        eq(poolRecoveries.koperasiId, koperasiId),
        inArray(poolRecoveries.status, [...OPEN_RECOVERY_STATUSES]),
      ),
    )
    .limit(1);
  if (open) throw new ApiError(409, "RECOVERY_PENDING");
}

/**
 * Builds the governance's `proposeRecovery` call for the Lokartha admin's own
 * wallet to send, from users the koperasi has (never wallets from the
 * request), and remembers the users and the hash of the call: only a
 * transaction with exactly this input is accepted afterwards. 409
 * `RECOVERY_PENDING` while another recovery is open (the chain's, or one
 * prepared or running here); see `resolveSigners` for the refusals about the
 * signers.
 */
export async function prepareRecoveryTransaction(
  ctx: Pick<RecoveryContext, "db" | "client" | "config">,
  target: { id: string; name: string },
  group: RecoverySigners,
  actorUserId: string,
): Promise<RecoveryTransaction> {
  for (const name of Object.keys(GROUPS)) {
    const size = group[name as keyof typeof GROUPS].length;
    if (size < 1 || size > MAX_SIGNERS_PER_ROLE) throw new InvalidRequest();
  }
  const { governance } = await poolOf(ctx.db, target.id);
  const signers = await resolveSigners(ctx.db, target.id, group);
  await requireNoOpenRecovery(ctx, target.id, governance);
  const data = encodeFunctionData({
    abi: poolGovernanceAbi,
    functionName: "proposeRecovery",
    args: [signers.wallets],
  });
  try {
    await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(poolRecoveries)
        .values({
          koperasiId: target.id,
          newSigners: signers.users,
          calldataHash: keccak256(data),
          proposedBy: actorUserId,
        })
        .returning({ id: poolRecoveries.id });
      if (!row) throw new Error("recovery insert returned no row");
      await audit(tx, {
        actorUserId,
        action: "recovery.transaction_prepared",
        objectType: "pool_recovery",
        objectId: row.id,
        meta: { koperasiId: target.id },
      });
    });
  } catch (error) {
    // A second request got in between the check and the insert.
    if (isUniqueViolation(error, ["pool_recoveries_open_key"])) {
      throw new ApiError(409, "RECOVERY_PENDING");
    }
    throw error;
  }
  return {
    to: governance,
    data,
    chainId: ctx.config.chain.chainId,
    summary:
      `Ganti seluruh penanda tangan koperasi ${target.name} dengan ${signers.users.officers.length} petugas, ` +
      `${signers.users.managers.length} pengurus, dan ${signers.users.supervisors.length} pengawas. ` +
      "Penggantian baru berjalan setelah masa tunda 7 hari, dan pengurus atau pengawas yang lama bisa membatalkannya sebelum itu. " +
      "Kirim transaksi ini dari wallet admin Lokartha.",
  };
}

const NoMatchingEvent = (): ApiError =>
  new ApiError(422, "NO_MATCHING_ONCHAIN_EVENT");

/** The recovery whose proposal `txHash` is, if one was recorded. */
async function recordedBy(
  db: Db,
  txHash: Hex,
): Promise<RecoveryRow | undefined> {
  const [found] = await db
    .select()
    .from(poolRecoveries)
    .where(eq(poolRecoveries.txHash, txHash));
  return found;
}

/**
 * Accepts the admin's own `proposeRecovery` transaction: it must have
 * succeeded, been sent to this koperasi's governance with exactly the input
 * prepared for it (which binds the new signers to what was prepared), and the
 * governance itself must have announced the proposal. The recovery is then
 * `pending`, with the id and the time the event gives, the users who signed for
 * the koperasi then kept for the notices, and every current signer told.
 *
 * The same transaction again returns the recovery it recorded; one recorded
 * for another koperasi is 409 `RECOVERY_TX_USED`. Any other mismatch is 422
 * `NO_MATCHING_ONCHAIN_EVENT`.
 */
export async function confirmRecoveryTransaction(
  ctx: Pick<RecoveryContext, "db" | "client" | "clock">,
  target: { id: string },
  txHash: Hex,
  actorUserId: string,
): Promise<RecoveryRow> {
  const { db, client, clock } = ctx;
  const hash = txHash.toLowerCase() as Hex;
  const known = (found: RecoveryRow | undefined): RecoveryRow | undefined => {
    if (!found) return undefined;
    if (found.koperasiId !== target.id) {
      throw new ApiError(409, "RECOVERY_TX_USED");
    }
    return found;
  };
  const before = known(await recordedBy(db, hash));
  if (before) return before;

  const { governance } = await poolOf(db, target.id);
  const receipt = await client
    .getTransactionReceipt({ hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) {
        throw NoMatchingEvent();
      }
      throw error;
    });
  const transaction = await client
    .getTransaction({ hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionNotFoundError) throw NoMatchingEvent();
      throw error;
    });
  if (
    receipt.status !== "success" ||
    !receipt.to ||
    !transaction.to ||
    getAddress(receipt.to) !== governance ||
    getAddress(transaction.to) !== governance
  ) {
    throw NoMatchingEvent();
  }
  const [prepared] = await db
    .select()
    .from(poolRecoveries)
    .where(
      and(
        eq(poolRecoveries.koperasiId, target.id),
        eq(poolRecoveries.status, "proposed"),
        eq(poolRecoveries.calldataHash, keccak256(transaction.input)),
      ),
    );
  if (!prepared) throw NoMatchingEvent();
  // Only what the governance itself emitted counts: another contract can log any event.
  const event = parseEventLogs({
    abi: poolGovernanceAbi,
    eventName: "RecoveryProposed",
    logs: receipt.logs.filter((log) => getAddress(log.address) === governance),
  })[0];
  if (!event) throw NoMatchingEvent();

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(recoveryLockOf(prepared.id));
      const [moved] = await tx
        .update(poolRecoveries)
        .set({
          status: "pending",
          recoveryId: event.args.recoveryId,
          executableAt: new Date(Number(event.args.executableAt) * 1000),
          txHash: hash,
          oldSigners: await signersOf(tx, target.id),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(poolRecoveries.id, prepared.id),
            eq(poolRecoveries.status, "proposed"),
          ),
        )
        .returning();
      if (!moved) {
        // Another request recorded it first: that is the answer, for the same transaction.
        const winner = known(await recordedBy(tx, hash));
        if (winner) return winner;
        throw new ApiError(409, "INVALID_STATUS");
      }
      await audit(tx, {
        actorUserId,
        action: "recovery.proposed",
        objectType: "pool_recovery",
        objectId: moved.id,
        meta: { koperasiId: target.id },
      });
      await notifyPoolSigners(tx, {
        koperasiId: target.id,
        kind: "recovery_proposed",
        subjectId: moved.id,
        simDay: simDayOf(clock),
        payload: { executableAt: moved.executableAt?.toISOString() },
      });
      return moved;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ApiError(409, "RECOVERY_TX_USED");
    }
    throw error;
  }
}

/** What a manager or a supervisor of the old set signs to cancel a recovery: its id on chain, and no parameters. */
function cancelApproval(row: Pick<RecoveryRow, "recoveryId">): {
  subjectHex: Hex;
  paramsHash: Hex;
} {
  if (!row.recoveryId) {
    throw new Error("a recovery without an id cannot be cancelled");
  }
  return { subjectHex: row.recoveryId as Hex, paramsHash: zeroHash };
}

/** What a manager or a supervisor is asked to sign to cancel a recovery that waits. */
export async function prepareRecoveryCancel(
  ctx: RecoveryContext,
  input: { recovery: RecoveryRow; userId: string },
): ReturnType<typeof preparePoolApproval> {
  const { recovery } = input;
  requirePending(recovery);
  return preparePoolApproval(ctx, {
    koperasiId: recovery.koperasiId,
    userId: input.userId,
    subjectKind: "recovery",
    subjectId: recovery.id,
    action: "CancelRecovery",
    ...cancelApproval(recovery),
    requiredRole: "manager_or_supervisor",
    summary:
      "Batalkan pemulihan darurat yang sedang menunggu masa tunda. Daftar penanda tangan koperasi tetap seperti sekarang.",
  });
}

/**
 * Keeps the signature of one manager or supervisor and queues the
 * governance's `cancelRecovery` with it, in the transaction that marks the
 * signature as carried: the recovery is `cancelling`. An officer's signature is
 * refused (422 `APPROVAL_SIGNER_MISMATCH`). Not pause-gated: a cancellation
 * only keeps things as they are.
 */
export async function signRecoveryCancel(
  ctx: RecoveryContext,
  input: {
    recovery: RecoveryRow;
    userId: string;
    nonce: string;
    signature: string;
  },
): Promise<{ jobId: string }> {
  const { recovery } = input;
  requirePending(recovery);
  const { approval } = await signPoolApproval(ctx, {
    koperasiId: recovery.koperasiId,
    userId: input.userId,
    subjectKind: "recovery",
    subjectId: recovery.id,
    action: "CancelRecovery",
    ...cancelApproval(recovery),
    requiredRole: "manager_or_supervisor",
    nonce: input.nonce,
    signature: input.signature,
  });
  const { governance } = await poolOf(ctx.db, recovery.koperasiId);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(recoveryLockOf(recovery.id));
    // Only while it still waits: the sweeper may have taken it to execution since.
    const [current] = await tx
      .select({
        status: poolRecoveries.status,
        cancelJobId: poolRecoveries.cancelJobId,
      })
      .from(poolRecoveries)
      .where(eq(poolRecoveries.id, recovery.id));
    if (current?.status !== "pending") {
      throw new ApiError(409, "INVALID_STATUS");
    }
    await tx
      .update(poolRecoveries)
      .set({
        status: "cancelling",
        statusBeforeCancel: current.status,
        updatedAt: sql`now()`,
      })
      .where(eq(poolRecoveries.id, recovery.id));
    const job = await enqueue(tx, {
      kind: "cancelRecovery",
      // A cancellation that reverted and was undone is queued again under the key of the one it follows.
      idempotencyKey: current.cancelJobId
        ? `recovery-cancel:${recovery.id}:${current.cancelJobId}`
        : `recovery-cancel:${recovery.id}`,
      sender: "relayer",
      address: governance,
      abi: "governance",
      functionName: "cancelRecovery",
      args: [approvalArg(approval)],
      koperasiId: recovery.koperasiId,
    });
    await consumeSignatures(tx, [approval.id], job.id);
    await tx
      .update(poolRecoveries)
      .set({ cancelJobId: job.id })
      .where(eq(poolRecoveries.id, recovery.id));
    await audit(tx, {
      actorUserId: input.userId,
      action: "recovery.cancelling",
      objectType: "pool_recovery",
      objectId: recovery.id,
      meta: { koperasiId: recovery.koperasiId, jobId: job.id },
    });
    return { jobId: job.id };
  });
}

/** A koperasi's latest recovery, or undefined when it has had none. */
export async function latestRecovery(
  db: Db,
  koperasiId: string,
): Promise<RecoveryRow | undefined> {
  const [found] = await db
    .select()
    .from(poolRecoveries)
    .where(eq(poolRecoveries.koperasiId, koperasiId))
    .orderBy(desc(poolRecoveries.createdAt), desc(poolRecoveries.id))
    .limit(1);
  return found;
}

/** Whether a manager or a supervisor has signed the cancellation of the recovery (whether or not a job carries it yet). */
export async function cancelSigned(
  db: Db,
  recoveryId: string,
): Promise<boolean> {
  const [found] = await db
    .select({ id: poolSignedApprovals.id })
    .from(poolSignedApprovals)
    .where(
      and(
        eq(poolSignedApprovals.subjectId, recoveryId),
        eq(poolSignedApprovals.action, "CancelRecovery"),
      ),
    )
    .orderBy(asc(poolSignedApprovals.createdAt))
    .limit(1);
  return found !== undefined;
}
