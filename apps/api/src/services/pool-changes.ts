import {
  CHANGE_PAGE,
  type ChangeInput,
  koperasiPoolFactoryAbi,
  MAX_SIGNERS_PER_ROLE,
  poolGovernanceAbi,
} from "@lokartha/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { koperasiMembers, poolChanges, users } from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { enqueue } from "../relayer/jobs";
import { lower } from "../util/values";
import { signerMismatch } from "./approval-signing";
import { audit } from "./audit";
import {
  addressPayload,
  type ChangeKind,
  type ChangeSignerRole,
  cancelChangeApproval,
  changeApproval,
  kindCode,
  paramsPayload,
  payloadAddress,
  payloadRef,
  refPayload,
  SIGNER_ROLE_CODES,
  signerPayload,
} from "./change-payloads";
import {
  approvalArg,
  completeSignatures,
  consumeSignatures,
  type PoolApprovalContext,
  preparePoolApproval,
  signPoolApproval,
} from "./pool-approvals";
import { poolOf } from "./pool-gate";
import { addWithdrawalAccountVersion } from "./pool-provisioning";
import { rupiah } from "./withdrawals";

export type ChangeRow = typeof poolChanges.$inferSelect;

/** The role a signer takes in the proposal of a change. */
export type ChangeRole = "manager" | "supervisor";

/** What a change needs to make its payload, and what to read of the chain: the pool, the clock and the keys. */
export interface ChangeContext extends Omit<PoolApprovalContext, "config"> {
  config: Pick<ApiConfig, "chain" | "columnKey">;
}

/** How long the governance holds a change before it can be executed: 72 hours. */
const CHANGE_DELAY_LABEL = "72 jam";
/** The governance refuses to move the payout destination for this long after a recovery (seconds). */
const RECOVERY_COOLDOWN_S = 7n * 86_400n;

const ROLE_LABEL: Record<ChangeSignerRole, string> = {
  officer: "petugas",
  manager: "pengurus",
  supervisor: "pengawas",
};
const MEMBER_ROLE: Record<ChangeSignerRole, string> = {
  officer: "koperasi_officer",
  manager: "koperasi_manager",
  supervisor: "koperasi_supervisor",
};

export const changeLockOf = (id: string): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`change:${id}`}))`;

/**
 * Whether a change of the kind `kind` is being executed for the koperasi: its
 * `executeChange` is queued or sent, and not yet settled. Read under the
 * koperasi's payout lock, so a payout and a change of its destination never
 * pass each other.
 */
export async function changeExecuting(
  tx: Db,
  koperasiId: string,
  kinds: readonly ChangeKind[],
): Promise<boolean> {
  const [found] = await tx
    .select({ id: poolChanges.id })
    .from(poolChanges)
    .where(
      and(
        eq(poolChanges.koperasiId, koperasiId),
        eq(poolChanges.status, "executing"),
        inArray(poolChanges.kind, [...kinds]),
      ),
    )
    .limit(1);
  return found !== undefined;
}

/** The statuses a change is signed, or cancelled, in: 409 `INVALID_STATUS` otherwise. */
function requireStatus(
  row: ChangeRow,
  statuses: readonly ChangeRow["status"][],
): void {
  if (!statuses.includes(row.status)) throw new ApiError(409, "INVALID_STATUS");
}

/** What a change asks of the chain and the koperasi before it is proposed. */
interface Subject {
  koperasiId: string;
  kind: ChangeKind;
  /** The signer's or off-ramp's address the payload names. */
  address?: Address;
  role?: ChangeSignerRole;
  userId?: string;
}

/** The subject of a stored change: the payload is the truth, the params name the user. */
function subjectOf(row: ChangeRow): Subject {
  const kind = row.kind as ChangeKind;
  const params = row.params as { userId?: string; role?: ChangeSignerRole };
  return {
    koperasiId: row.koperasiId,
    kind,
    address:
      kind === "SetParams" || kind === "SetWithdrawalAccount"
        ? undefined
        : payloadAddress(kind, row.payload as Hex),
    role: params.role,
    userId: params.userId,
  };
}

const ROLE_OF_CODE: Record<number, ChangeSignerRole> = {
  1: "officer",
  2: "manager",
  3: "supervisor",
};

/**
 * How many of the koperasi's active members with `role` hold that role on
 * chain now, apart from `exceptUserId`. The governance has no count to read, so
 * this is the best the API can know: the members it has, asked one by one.
 */
async function signersWith(
  ctx: Pick<ChangeContext, "db" | "client">,
  governance: Address,
  koperasiId: string,
  role: ChangeSignerRole,
  exceptUserId?: string,
): Promise<number> {
  const members = await ctx.db
    .selectDistinct({ userId: users.id, wallet: users.walletAddress })
    .from(koperasiMembers)
    .innerJoin(users, eq(users.id, koperasiMembers.userId))
    .where(
      and(
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
        eq(koperasiMembers.role, MEMBER_ROLE[role]),
      ),
    );
  const held = await Promise.all(
    members
      .filter((member) => member.wallet && member.userId !== exceptUserId)
      .map((member) =>
        ctx.client.readContract({
          address: governance,
          abi: poolGovernanceAbi,
          functionName: "roleOf",
          args: [getAddress(member.wallet as string)],
        }),
      ),
  );
  return held.filter((code) => Number(code) === SIGNER_ROLE_CODES[role]).length;
}

/**
 * Reads the chain and the koperasi for what the kind needs, and refuses with
 * `fail()` when it does not hold:
 *
 * - AddSigner: the user is an active member of the koperasi with that role,
 *   still holds the wallet the payload names, and that wallet holds no role.
 * - RemoveSigner: the wallet holds a role.
 * - SetOffRamp: the address is not a pool.
 * - SetOffRamp and SetWithdrawalAccount: no recovery ran within its cooldown
 *   (409 `RECOVERY_COOLDOWN`).
 *
 * The last signer of a role is not counted here: the governance has no way to
 * read it, and refuses the removal itself when it runs.
 */
async function requireHolds(
  ctx: Pick<ChangeContext, "db" | "client" | "config">,
  subject: Subject,
  fail: () => ApiError,
): Promise<void> {
  const { governance } = await poolOf(ctx.db, subject.koperasiId);
  const roleOf = async (account: Address): Promise<number> =>
    Number(
      await ctx.client.readContract({
        address: governance,
        abi: poolGovernanceAbi,
        functionName: "roleOf",
        args: [account],
      }),
    );

  if (subject.kind === "AddSigner") {
    const { address, role, userId } = subject;
    if (!address || !role || !userId) throw new Error("incomplete subject");
    const [member] = await ctx.db
      .select({ wallet: users.walletAddress })
      .from(koperasiMembers)
      .innerJoin(users, eq(users.id, koperasiMembers.userId))
      .where(
        and(
          eq(koperasiMembers.userId, userId),
          eq(koperasiMembers.koperasiId, subject.koperasiId),
          eq(koperasiMembers.status, "active"),
          eq(koperasiMembers.role, MEMBER_ROLE[role]),
        ),
      );
    if (!member || lower(member.wallet) !== lower(address)) throw fail();
    if ((await roleOf(address)) !== 0) throw fail();
    const count = await signersWith(ctx, governance, subject.koperasiId, role);
    if (count >= MAX_SIGNERS_PER_ROLE) throw fail();
  } else if (subject.kind === "RemoveSigner") {
    if (!subject.address) throw new Error("incomplete subject");
    const role = ROLE_OF_CODE[await roleOf(subject.address)];
    if (!role) throw fail();
    // The last signer of a role stays: the governance would refuse its removal 72 hours from now.
    const others = await signersWith(
      ctx,
      governance,
      subject.koperasiId,
      role,
      subject.userId,
    );
    if (others === 0) throw fail();
  } else if (subject.kind === "SetOffRamp") {
    if (!subject.address) throw new Error("incomplete subject");
    const isPool = await ctx.client.readContract({
      address: ctx.config.chain.deployments.factory,
      abi: koperasiPoolFactoryAbi,
      functionName: "isPool",
      args: [subject.address],
    });
    if (isPool) throw fail();
  }

  if (
    subject.kind === "SetOffRamp" ||
    subject.kind === "SetWithdrawalAccount"
  ) {
    const [recoveredAt, block] = await Promise.all([
      ctx.client.readContract({
        address: governance,
        abi: poolGovernanceAbi,
        functionName: "recoveredAt",
      }),
      ctx.client.getBlock({ blockTag: "latest" }),
    ]);
    if (
      recoveredAt !== 0n &&
      block.timestamp < recoveredAt + RECOVERY_COOLDOWN_S
    ) {
      throw new ApiError(409, "RECOVERY_COOLDOWN");
    }
  }
}

/** The wallet of a user, or undefined when the user has none (or does not exist). */
async function walletOf(db: Db, userId: string): Promise<Address | undefined> {
  const [user] = await db
    .select({ wallet: users.walletAddress })
    .from(users)
    .where(eq(users.id, userId));
  return user?.wallet ? getAddress(user.wallet) : undefined;
}

/**
 * What a new change is made of: its validated params, and its payload (none
 * yet for a withdrawal account change, whose reference is made with the row).
 * Refuses what the chain or the koperasi would not allow: 400 for an input
 * that cannot hold, 422 `SIGNER_WALLET_MISSING` for a user to add without a
 * wallet, 409 `RECOVERY_COOLDOWN`.
 */
async function build(
  ctx: ChangeContext,
  koperasiId: string,
  input: ChangeInput,
): Promise<{ params: Record<string, unknown>; payload: Hex | null }> {
  switch (input.kind) {
    case "AddSigner": {
      // The membership first: whether a user exists is not something to learn from the answer.
      const [member] = await ctx.db
        .select({ wallet: users.walletAddress })
        .from(koperasiMembers)
        .innerJoin(users, eq(users.id, koperasiMembers.userId))
        .where(
          and(
            eq(koperasiMembers.userId, input.userId),
            eq(koperasiMembers.koperasiId, koperasiId),
            eq(koperasiMembers.status, "active"),
            eq(koperasiMembers.role, MEMBER_ROLE[input.role]),
          ),
        );
      if (!member) throw new InvalidRequest();
      if (!member.wallet) throw new ApiError(422, "SIGNER_WALLET_MISSING");
      const wallet = getAddress(member.wallet);
      const subject: Subject = {
        koperasiId,
        kind: input.kind,
        address: wallet,
        role: input.role,
        userId: input.userId,
      };
      await requireHolds(ctx, subject, () => new InvalidRequest());
      return {
        params: { userId: input.userId, role: input.role },
        payload: signerPayload(wallet, input.role),
      };
    }
    case "RemoveSigner": {
      const wallet = await walletOf(ctx.db, input.userId);
      if (!wallet) throw new InvalidRequest();
      await requireHolds(
        ctx,
        { koperasiId, kind: input.kind, address: wallet, userId: input.userId },
        () => new InvalidRequest(),
      );
      return {
        params: { userId: input.userId },
        payload: addressPayload(wallet),
      };
    }
    case "SetParams":
      return { params: input.params, payload: paramsPayload(input.params) };
    case "SetWithdrawalAccount":
      await requireHolds(
        ctx,
        { koperasiId, kind: input.kind },
        () => new InvalidRequest(),
      );
      return { params: {}, payload: null };
    case "SetOffRamp": {
      const address = getAddress(input.address);
      await requireHolds(
        ctx,
        { koperasiId, kind: input.kind, address },
        () => new InvalidRequest(),
      );
      return { params: { address }, payload: addressPayload(address) };
    }
  }
}

/**
 * Starts a change (`signing`): the pool must exist, and the change must hold
 * against the chain now (see `build`). A withdrawal account change makes the
 * next commitment version, not active until the change is executed.
 */
export async function createChange(
  ctx: ChangeContext,
  input: { koperasiId: string; userId: string; change: ChangeInput },
): Promise<ChangeRow> {
  await poolOf(ctx.db, input.koperasiId);
  const made = await build(ctx, input.koperasiId, input.change);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(changeLockOf(`create:${input.koperasiId}`));
    const payload =
      made.payload ??
      refPayload(
        await addWithdrawalAccountVersion(tx, ctx.config, input.koperasiId),
      );
    const [row] = await tx
      .insert(poolChanges)
      .values({
        koperasiId: input.koperasiId,
        kind: input.change.kind,
        params: made.params,
        payload,
        proposedBy: input.userId,
      })
      .returning();
    if (!row) throw new Error("change insert returned no row");
    await audit(tx, {
      actorUserId: input.userId,
      action: "change.created",
      objectType: "pool_change",
      objectId: row.id,
      meta: { koperasiId: row.koperasiId, kind: row.kind },
    });
    return row;
  });
}

/** What a change says in plain words, for the person who signs it. */
function describe(row: ChangeRow): string {
  const params = row.params as {
    role?: ChangeSignerRole;
    singleApprovalLimit?: number;
  };
  const tail = `Perubahan baru berjalan setelah masa tunda ${CHANGE_DELAY_LABEL}, dan bisa dibatalkan sebelum itu.`;
  switch (row.kind as ChangeKind) {
    case "AddSigner":
      return `Setujui penambahan penanda tangan baru dengan peran ${ROLE_LABEL[params.role ?? "officer"]} untuk koperasi. ${tail}`;
    case "RemoveSigner":
      return `Setujui pencabutan seorang penanda tangan koperasi. ${tail}`;
    case "SetParams":
      return `Setujui pengaturan pinjaman koperasi yang baru: bunga, batas pinjaman, batas persetujuan tunggal ${rupiah(params.singleApprovalLimit ?? 0)}, masa tunda penarikan, dan biaya layanan. ${tail}`;
    case "SetWithdrawalAccount":
      return `Setujui penggantian rekening penarikan kas koperasi. ${tail}`;
    case "SetOffRamp":
      return `Setujui penggantian tujuan pencairan penarikan kas koperasi. ${tail}`;
  }
}

/**
 * The slot of a proposal the user signs: the manager's or the supervisor's. A
 * user who holds both roles in the koperasi signs the one the wallet holds on
 * chain, so the answer does not depend on the order of the rows. Anyone who
 * holds neither is a 404.
 */
export async function proposalSlot(
  ctx: Pick<ChangeContext, "db" | "client">,
  koperasiId: string,
  userId: string,
): Promise<ChangeRole> {
  const rows = await ctx.db
    .select({ role: koperasiMembers.role })
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.userId, userId),
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
      ),
    );
  const manager = rows.some((row) => row.role === "koperasi_manager");
  const supervisor = rows.some((row) => row.role === "koperasi_supervisor");
  if (!manager && !supervisor) throw new NotFound();
  if (manager !== supervisor) return manager ? "manager" : "supervisor";
  const wallet = await walletOf(ctx.db, userId);
  if (!wallet) return "manager";
  const { governance } = await poolOf(ctx.db, koperasiId);
  const onChain = await ctx.client.readContract({
    address: governance,
    abi: poolGovernanceAbi,
    functionName: "roleOf",
    args: [wallet],
  });
  return Number(onChain) === SIGNER_ROLE_CODES.supervisor
    ? "supervisor"
    : "manager";
}

/** What the manager or the supervisor is asked to sign to propose the change. */
export async function prepareChange(
  ctx: ChangeContext,
  input: { change: ChangeRow; userId: string; role: ChangeRole },
): ReturnType<typeof preparePoolApproval> {
  const { change } = input;
  requireStatus(change, ["signing"]);
  await requireHolds(
    ctx,
    subjectOf(change),
    () => new ApiError(409, "STALE_DATA"),
  );
  return preparePoolApproval(ctx, {
    koperasiId: change.koperasiId,
    userId: input.userId,
    subjectKind: "change",
    subjectId: change.id,
    action: "ProposeChange",
    ...changeApproval(change),
    requiredRole: input.role,
    summary: describe(change),
  });
}

/**
 * Keeps the signature of the manager or the supervisor. When both are in, the
 * governance's `proposeChange` is queued in the same transaction that marks
 * the signatures as carried by it, and the change is `proposing`. What the
 * change needs of the chain is read again before every signature, the last
 * included: 409 `STALE_DATA` for one that no longer holds, 409
 * `RECOVERY_COOLDOWN`. Proposing is not pause-gated: the governance takes it.
 */
export async function signChange(
  ctx: ChangeContext,
  input: {
    change: ChangeRow;
    userId: string;
    role: ChangeRole;
    nonce: string;
    signature: string;
  },
): Promise<{ jobId: string | null }> {
  const { change } = input;
  requireStatus(change, ["signing"]);
  // Before the signature is taken, so a signer is not left holding one the governance cannot use.
  await requireHolds(
    ctx,
    subjectOf(change),
    () => new ApiError(409, "STALE_DATA"),
  );
  await signPoolApproval(ctx, {
    koperasiId: change.koperasiId,
    userId: input.userId,
    subjectKind: "change",
    subjectId: change.id,
    action: "ProposeChange",
    ...changeApproval(change),
    requiredRole: input.role,
    nonce: input.nonce,
    signature: input.signature,
  });
  return queueProposal(ctx, change);
}

/** Queues `proposeChange` once both signatures are live; `jobId` is null while one is missing. */
async function queueProposal(
  ctx: Pick<ChangeContext, "db" | "clock">,
  change: ChangeRow,
): Promise<{ jobId: string | null }> {
  const id = change.id;
  if (!(await completeSignatures(ctx.db, ctx.clock, id, "ProposeChange"))) {
    return { jobId: null };
  }
  const { governance } = await poolOf(ctx.db, change.koperasiId);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(changeLockOf(id));
    const [current] = await tx
      .select({
        status: poolChanges.status,
        proposeJobId: poolChanges.proposeJobId,
      })
      .from(poolChanges)
      .where(eq(poolChanges.id, id));
    // The other signer's request got here first and queued it: that is the job.
    if (current?.status !== "signing") {
      return { jobId: current?.proposeJobId ?? null };
    }
    const signatures = await completeSignatures(
      tx,
      ctx.clock,
      id,
      "ProposeChange",
    );
    if (!signatures) return { jobId: null };
    const job = await enqueue(tx, {
      kind: "proposeChange",
      idempotencyKey: `change-propose:${id}`,
      sender: "relayer",
      address: governance,
      abi: "governance",
      functionName: "proposeChange",
      args: [
        kindCode(change.kind as ChangeKind),
        change.payload,
        signatures.map(approvalArg),
      ],
      koperasiId: change.koperasiId,
    });
    await consumeSignatures(
      tx,
      signatures.map((signature) => signature.id),
      job.id,
    );
    await tx
      .update(poolChanges)
      .set({ status: "proposing", proposeJobId: job.id, updatedAt: sql`now()` })
      .where(eq(poolChanges.id, id));
    await audit(tx, {
      actorUserId: null,
      action: "change.proposing",
      objectType: "pool_change",
      objectId: id,
      meta: { koperasiId: change.koperasiId, jobId: job.id },
    });
    return { jobId: job.id };
  });
}

/**
 * 422 `APPROVAL_SIGNER_MISMATCH` for the signer a removal is about: a signer
 * about to be removed must not be able to veto its own removal (the governance
 * refuses it too, but the API says so before anything goes on chain).
 */
async function refuseTarget(
  db: Db,
  change: ChangeRow,
  userId: string,
): Promise<void> {
  if (change.kind !== "RemoveSigner") return;
  const target = (change.params as { userId?: string }).userId;
  const wallet = await walletOf(db, userId);
  if (
    target === userId ||
    (wallet !== undefined &&
      wallet === payloadAddress("RemoveSigner", change.payload as Hex))
  ) {
    throw signerMismatch();
  }
}

/** What a signer is asked to sign to cancel a change that waits. */
export async function prepareChangeCancel(
  ctx: ChangeContext,
  input: { change: ChangeRow; userId: string },
): ReturnType<typeof preparePoolApproval> {
  const { change } = input;
  requireStatus(change, ["pending"]);
  await refuseTarget(ctx.db, change, input.userId);
  return preparePoolApproval(ctx, {
    koperasiId: change.koperasiId,
    userId: input.userId,
    subjectKind: "change",
    subjectId: change.id,
    action: "CancelChange",
    ...cancelChangeApproval(change),
    requiredRole: "any_signer",
    summary:
      "Batalkan perubahan pengaturan koperasi yang sedang menunggu masa tunda. Pengaturan tetap seperti sekarang.",
  });
}

/**
 * Keeps the signature of any one signer, except the one a removal is about,
 * and queues the governance's `cancelChange` with it, in the transaction that
 * marks the signature as carried: the change is `cancelling`. Not
 * pause-gated: a cancellation only keeps things as they are.
 */
export async function signChangeCancel(
  ctx: ChangeContext,
  input: {
    change: ChangeRow;
    userId: string;
    nonce: string;
    signature: string;
  },
): Promise<{ jobId: string }> {
  const { change } = input;
  requireStatus(change, ["pending"]);
  await refuseTarget(ctx.db, change, input.userId);
  // Under the lock and before the signature is kept: a refused cancellation leaves none behind.
  await ctx.db.transaction(async (tx) => {
    await tx.execute(changeLockOf(change.id));
    const [current] = await tx
      .select({ status: poolChanges.status })
      .from(poolChanges)
      .where(eq(poolChanges.id, change.id));
    if (current?.status !== "pending") {
      throw new ApiError(409, "INVALID_STATUS");
    }
  });
  const { approval } = await signPoolApproval(ctx, {
    koperasiId: change.koperasiId,
    userId: input.userId,
    subjectKind: "change",
    subjectId: change.id,
    action: "CancelChange",
    ...cancelChangeApproval(change),
    requiredRole: "any_signer",
    nonce: input.nonce,
    signature: input.signature,
  });
  const { governance } = await poolOf(ctx.db, change.koperasiId);
  return ctx.db.transaction(async (tx) => {
    await tx.execute(changeLockOf(change.id));
    // Only while it still waits: the sweeper may have taken it to execution since.
    const [current] = await tx
      .select({
        status: poolChanges.status,
        cancelJobId: poolChanges.cancelJobId,
      })
      .from(poolChanges)
      .where(eq(poolChanges.id, change.id));
    if (current?.status !== "pending")
      throw new ApiError(409, "INVALID_STATUS");
    await tx
      .update(poolChanges)
      .set({
        status: "cancelling",
        statusBeforeCancel: current.status,
        updatedAt: sql`now()`,
      })
      .where(eq(poolChanges.id, change.id));
    const job = await enqueue(tx, {
      kind: "cancelChange",
      // A cancellation that reverted and was undone is queued again under the key of the one it follows.
      idempotencyKey: current.cancelJobId
        ? `change-cancel:${change.id}:${current.cancelJobId}`
        : `change-cancel:${change.id}`,
      sender: "relayer",
      address: governance,
      abi: "governance",
      functionName: "cancelChange",
      args: [cancelChangeApproval(change).subjectHex, approvalArg(approval)],
      koperasiId: change.koperasiId,
    });
    await consumeSignatures(tx, [approval.id], job.id);
    await tx
      .update(poolChanges)
      .set({ cancelJobId: job.id })
      .where(eq(poolChanges.id, change.id));
    await audit(tx, {
      actorUserId: input.userId,
      action: "change.cancelling",
      objectType: "pool_change",
      objectId: change.id,
      meta: { koperasiId: change.koperasiId, jobId: job.id },
    });
    return { jobId: job.id };
  });
}

/** The most changes a list answers with. */

/** A koperasi's changes, the newest first. */
export function listChanges(db: Db, koperasiId: string): Promise<ChangeRow[]> {
  return db
    .select()
    .from(poolChanges)
    .where(eq(poolChanges.koperasiId, koperasiId))
    .orderBy(desc(poolChanges.createdAt), desc(poolChanges.id))
    .limit(CHANGE_PAGE);
}

/** The reference a withdrawal account change puts on chain, for the handler that activates it. */
export const accountRefOf = (row: Pick<ChangeRow, "payload">): Hex =>
  payloadRef(row.payload as Hex);
