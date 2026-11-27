import { poolGovernanceAbi } from "@lokartha/shared";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { getAddress, type Hex, type PublicClient } from "viem";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  type KOPERASI_ROLES,
  koperasiMembers,
  type POOL_APPROVAL_ACTIONS,
  type POOL_REQUIRED_ROLES,
  type POOL_SIGNER_ROLES,
  type POOL_SUBJECT_KINDS,
  poolPreparedApprovals,
  poolSignedApprovals,
  users,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { lower } from "../util/values";
import {
  APPROVAL_REUSE_MARGIN_S,
  APPROVAL_TTL_S,
  buildApprovalTypedData,
  newNonce,
  parseSigningInput,
  recoverSigner,
  serializableTypedData,
  signerMismatch,
} from "./approval-signing";
import { MIN_DEADLINE_LEFT_S } from "./approve-job";
import { audit } from "./audit";
import { poolOf } from "./pool-gate";

export type PoolApprovalAction = (typeof POOL_APPROVAL_ACTIONS)[number];
export type PoolSubjectKind = (typeof POOL_SUBJECT_KINDS)[number];
/** Who may sign: a manager, a supervisor, any signer role, or a manager or a supervisor. */
export type RequiredRole = (typeof POOL_REQUIRED_ROLES)[number];
type SignerRole = (typeof POOL_SIGNER_ROLES)[number];
type MemberRole = (typeof KOPERASI_ROLES)[number];
export type PoolSignedApprovalRow = typeof poolSignedApprovals.$inferSelect;

/** The pool governance's `SignerRole` values. */
const CHAIN_ROLES: Record<number, SignerRole> = {
  1: "officer",
  2: "manager",
  3: "supervisor",
};
const MEMBER_ROLE: Record<SignerRole, MemberRole> = {
  officer: "koperasi_officer",
  manager: "koperasi_manager",
  supervisor: "koperasi_supervisor",
};

/** The signer roles each requirement accepts, on chain and in the koperasi. */
const ACCEPTS: Record<RequiredRole, readonly SignerRole[]> = {
  manager: ["manager"],
  supervisor: ["supervisor"],
  any_signer: ["officer", "manager", "supervisor"],
  manager_or_supervisor: ["manager", "supervisor"],
};

interface ActionSpec {
  /** The contract's `Action` enum value. */
  code: number;
  kind: PoolSubjectKind;
  /** The requirements an approval of the action is asked with. */
  roles: readonly RequiredRole[];
  /** Whether the action takes a manager's and a supervisor's signature, one each. */
  positional: boolean;
}

/** The pool's approval actions: the contract's `Action` value, subject kind and signers of each. */
export const ACTIONS = {
  Withdraw: {
    code: 8,
    kind: "withdrawal",
    roles: ["manager", "supervisor"],
    positional: true,
  },
  CancelWithdrawal: {
    code: 9,
    kind: "withdrawal",
    roles: ["any_signer"],
    positional: false,
  },
  ProposeChange: {
    code: 10,
    kind: "change",
    roles: ["manager", "supervisor"],
    positional: true,
  },
  CancelChange: {
    code: 11,
    kind: "change",
    roles: ["any_signer"],
    positional: false,
  },
  CancelRecovery: {
    code: 12,
    kind: "recovery",
    roles: ["manager_or_supervisor"],
    positional: false,
  },
} as const satisfies Record<PoolApprovalAction, ActionSpec>;

/** The `subject` and `paramsHash` of a pool approval, as the typed data holds them. */
export interface ApprovalSpec {
  subjectHex: Hex;
  paramsHash: Hex;
}

/** A signed approval as the governance and the pool take it in a call. */
export const approvalArg = (row: PoolSignedApprovalRow) => ({
  signer: getAddress(row.signerAddress),
  nonce: BigInt(row.nonce),
  deadline: BigInt(Math.floor(row.deadline.getTime() / 1000)),
  signature: row.signature as Hex,
});

export interface PoolApprovalContext {
  db: Db;
  config: Pick<ApiConfig, "chain">;
  clock: Clock;
  /** Reads the signer's role from the pool's governance. */
  client: PublicClient;
}

/**
 * What a pool-level approval is for, built by the caller from the stored row
 * of the subject (a withdrawal, a change or a recovery), never from a request:
 * `subjectHex` and `paramsHash` are the typed data's `subject` and
 * `paramsHash`.
 */
export interface PoolApprovalSubject {
  koperasiId: string;
  /** The user who signs. */
  userId: string;
  subjectKind: PoolSubjectKind;
  subjectId: string;
  action: PoolApprovalAction;
  subjectHex: Hex;
  paramsHash: Hex;
  requiredRole: RequiredRole;
}

export interface PreparedPoolApproval {
  /** JSON for the wallet: the uint256 values are decimal strings. */
  typedData: unknown;
  summary: string;
  nonce: string;
  deadline: string;
}

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** The action's spec, after checking that the subject kind and the requirement belong to it. */
function specOf(subject: PoolApprovalSubject): ActionSpec {
  for (const value of [subject.subjectHex, subject.paramsHash]) {
    if (!BYTES32.test(value))
      throw new Error("a pool approval needs bytes32 hashes");
  }
  const spec: ActionSpec = ACTIONS[subject.action];
  if (spec.kind !== subject.subjectKind) {
    throw new Error(
      `${subject.action} is about a ${spec.kind}, not a ${subject.subjectKind}`,
    );
  }
  if (!spec.roles.includes(subject.requiredRole)) {
    throw new Error(
      `${subject.action} cannot be asked of ${subject.requiredRole}`,
    );
  }
  return spec;
}

/** 422 `APPROVAL_SIGNER_MISMATCH` unless the user is an active member of the koperasi in a role the requirement accepts. */
async function requireMembership(
  db: Db,
  subject: PoolApprovalSubject,
): Promise<void> {
  const accepted = ACCEPTS[subject.requiredRole].map(
    (role) => MEMBER_ROLE[role],
  );
  const [membership] = await db
    .select({ id: koperasiMembers.id })
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.userId, subject.userId),
        eq(koperasiMembers.koperasiId, subject.koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(koperasiMembers.role, accepted),
      ),
    )
    .limit(1);
  if (!membership) throw signerMismatch();
}

/** The signatures of a subject's action that no job carries yet, that are not void and that have time left. */
function liveSignatures(
  tx: Db,
  subject: PoolApprovalSubject,
  usableUntil: Date,
): Promise<PoolSignedApprovalRow[]> {
  return tx
    .select()
    .from(poolSignedApprovals)
    .where(
      and(
        eq(poolSignedApprovals.subjectId, subject.subjectId),
        eq(poolSignedApprovals.action, subject.action),
        isNull(poolSignedApprovals.consumedByJobId),
        isNull(poolSignedApprovals.voidedAt),
        gt(poolSignedApprovals.deadline, usableUntil),
      ),
    );
}

/**
 * Whether the user may still sign as `requiredRole`, given the live
 * signatures. A manager's and a supervisor's signature are two different users':
 * 422 `APPROVAL_SIGNER_MISMATCH` for a user who signed as the other role, and
 * 409 `APPROVAL_USED` when the role signed already (any signer's and a
 * manager's or supervisor's single signature is taken once it is there).
 */
function requireOpenSlot(
  live: readonly PoolSignedApprovalRow[],
  subject: PoolApprovalSubject,
  spec: ActionSpec,
): void {
  if (!spec.positional) {
    if (live.length > 0) throw new ApiError(409, "APPROVAL_USED");
    return;
  }
  if (
    live.some(
      (row) =>
        row.signerUserId === subject.userId &&
        row.signerRole !== subject.requiredRole,
    )
  ) {
    throw signerMismatch();
  }
  if (live.some((row) => row.signerRole === subject.requiredRole)) {
    throw new ApiError(409, "APPROVAL_USED");
  }
}

const lockOf = (subject: PoolApprovalSubject): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`pool-approval:${subject.subjectId}:${subject.action}`}))`;

/**
 * Prepares the pool-level approval of `subject.action` for the user: the typed
 * data to sign, `summary` (what it says in plain words, written by the caller
 * from the subject's row), and the nonce and deadline it holds. The values are
 * stored, so the signature is accepted only for exactly these. Asking again for
 * the same thing gives the same typed data until it is used or nearly expired.
 *
 * 422 `APPROVAL_SIGNER_MISMATCH` unless the user holds a role the requirement
 * accepts in the koperasi (or already signed as the other role of the same
 * action), 409 `APPROVAL_USED` when that role signed already, and 409
 * `POOL_NOT_READY` when the koperasi has no pool.
 */
export async function preparePoolApproval(
  ctx: PoolApprovalContext,
  input: PoolApprovalSubject & { summary: string },
): Promise<PreparedPoolApproval> {
  const spec = specOf(input);
  await requireMembership(ctx.db, input);
  const { pool, governance } = await poolOf(ctx.db, input.koperasiId);
  const now = new Date(ctx.clock.nowMs());
  const reusableUntil = new Date(
    now.getTime() + APPROVAL_REUSE_MARGIN_S * 1000,
  );

  return ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(input));
    requireOpenSlot(
      await liveSignatures(tx, input, reusableUntil),
      input,
      spec,
    );

    const [open] = await tx
      .select()
      .from(poolPreparedApprovals)
      .where(
        and(
          eq(poolPreparedApprovals.signerUserId, input.userId),
          eq(poolPreparedApprovals.koperasiId, input.koperasiId),
          eq(poolPreparedApprovals.subjectKind, input.subjectKind),
          eq(poolPreparedApprovals.subjectId, input.subjectId),
          eq(poolPreparedApprovals.action, input.action),
          eq(poolPreparedApprovals.signerRole, input.requiredRole),
          eq(poolPreparedApprovals.subjectHex, input.subjectHex),
          eq(poolPreparedApprovals.paramsHash, input.paramsHash),
          isNull(poolPreparedApprovals.usedAt),
          gt(poolPreparedApprovals.deadline, reusableUntil),
        ),
      )
      .orderBy(desc(poolPreparedApprovals.createdAt))
      .limit(1);

    let row = open;
    if (!row) {
      const nowS = Math.floor(now.getTime() / 1000);
      [row] = await tx
        .insert(poolPreparedApprovals)
        .values({
          koperasiId: input.koperasiId,
          subjectKind: input.subjectKind,
          subjectId: input.subjectId,
          action: input.action,
          signerUserId: input.userId,
          signerRole: input.requiredRole,
          subjectHex: input.subjectHex,
          paramsHash: input.paramsHash,
          nonce: newNonce(),
          deadline: new Date((nowS + APPROVAL_TTL_S) * 1000),
        })
        .returning();
      await audit(tx, {
        actorUserId: input.userId,
        action: "pool_approval.prepared",
        objectType: "koperasi",
        objectId: input.koperasiId,
        meta: {
          subjectId: input.subjectId,
          subjectKind: input.subjectKind,
          approval: input.action,
        },
      });
    }
    if (!row) throw new Error("prepared pool approval insert returned no row");
    const deadline = BigInt(Math.floor(row.deadline.getTime() / 1000));
    return {
      typedData: serializableTypedData(
        buildApprovalTypedData(ctx.config.chain.chainId, {
          pool,
          governance,
          action: spec.code,
          subject: input.subjectHex,
          paramsHash: input.paramsHash,
          nonce: BigInt(row.nonce),
          deadline,
        }),
      ),
      summary: input.summary,
      nonce: row.nonce,
      deadline: deadline.toString(),
    };
  });
}

/**
 * Verifies the signature of a prepared pool-level approval and keeps it for
 * the pool call that will carry it (Tasks that queue the call read it with
 * `signaturesFor`). Nothing is kept unless
 *
 * 1. it matches what was prepared for this user, once, before its deadline
 *    (404 when none was ever prepared for this user and subject, 409
 *    `APPROVAL_USED` for a replay, 409 `APPROVAL_EXPIRED` past the deadline,
 *    and 409 `STALE_DATA` when the subject's row no longer gives the
 *    `subjectHex` and `paramsHash` that were prepared),
 * 2. the signature recovers, over typed data rebuilt from the stored values, to
 *    the wallet bound to the logged-in user (never to an address from the
 *    request), and
 * 3. that wallet holds a role the requirement accepts in the pool's governance
 *    on chain, and the user holds one in the koperasi (422
 *    `APPROVAL_SIGNER_MISMATCH` for both).
 *
 * A manager and a supervisor must be two different users (422), and each
 * signs once (409 `APPROVAL_USED`).
 */
export async function signPoolApproval(
  ctx: PoolApprovalContext,
  input: PoolApprovalSubject & { nonce: string; signature: string },
): Promise<{ approval: PoolSignedApprovalRow }> {
  const spec = specOf(input);
  const parsed = parseSigningInput(input);
  const now = new Date(ctx.clock.nowMs());

  const [prepared] = await ctx.db
    .select()
    .from(poolPreparedApprovals)
    .where(
      and(
        eq(poolPreparedApprovals.signerUserId, input.userId),
        eq(poolPreparedApprovals.nonce, parsed.nonce.toString()),
        eq(poolPreparedApprovals.koperasiId, input.koperasiId),
        eq(poolPreparedApprovals.subjectKind, input.subjectKind),
        eq(poolPreparedApprovals.subjectId, input.subjectId),
        eq(poolPreparedApprovals.action, input.action),
      ),
    );
  if (!prepared) throw new NotFound();
  if (prepared.usedAt !== null) throw new ApiError(409, "APPROVAL_USED");
  // One that is about to run out would not last until the pool mines it.
  const usableUntil = new Date(now.getTime() + MIN_DEADLINE_LEFT_S * 1000);
  if (prepared.deadline <= usableUntil) {
    throw new ApiError(409, "APPROVAL_EXPIRED");
  }
  if (
    prepared.signerRole !== input.requiredRole ||
    lower(prepared.subjectHex) !== lower(input.subjectHex) ||
    lower(prepared.paramsHash) !== lower(input.paramsHash)
  ) {
    throw new ApiError(409, "STALE_DATA");
  }

  const { pool, governance } = await poolOf(ctx.db, input.koperasiId);
  const typedData = buildApprovalTypedData(ctx.config.chain.chainId, {
    pool,
    governance,
    action: spec.code,
    subject: prepared.subjectHex as Hex,
    paramsHash: prepared.paramsHash as Hex,
    nonce: parsed.nonce,
    deadline: BigInt(Math.floor(prepared.deadline.getTime() / 1000)),
  });
  const signer = await recoverSigner(typedData, parsed.signature);
  const [user] = await ctx.db
    .select({ wallet: users.walletAddress })
    .from(users)
    .where(eq(users.id, input.userId));
  if (!signer || !user?.wallet || getAddress(user.wallet) !== signer) {
    throw signerMismatch();
  }
  await requireMembership(ctx.db, input);
  const onChain = await ctx.client.readContract({
    address: governance,
    abi: poolGovernanceAbi,
    functionName: "roleOf",
    args: [signer],
  });
  const signerRole = CHAIN_ROLES[Number(onChain)];
  if (!signerRole || !ACCEPTS[input.requiredRole].includes(signerRole)) {
    throw signerMismatch();
  }

  return ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(input));
    // Once: the first request to mark it used wins.
    const [consumed] = await tx
      .update(poolPreparedApprovals)
      .set({ usedAt: now })
      .where(
        and(
          eq(poolPreparedApprovals.id, prepared.id),
          isNull(poolPreparedApprovals.usedAt),
        ),
      )
      .returning({ id: poolPreparedApprovals.id });
    if (!consumed) throw new ApiError(409, "APPROVAL_USED");
    requireOpenSlot(await liveSignatures(tx, input, usableUntil), input, spec);

    let row: PoolSignedApprovalRow | undefined;
    try {
      [row] = await tx
        .insert(poolSignedApprovals)
        .values({
          koperasiId: input.koperasiId,
          subjectKind: input.subjectKind,
          subjectId: input.subjectId,
          action: input.action,
          signerUserId: input.userId,
          signerAddress: signer,
          signerRole,
          subjectHex: prepared.subjectHex,
          paramsHash: prepared.paramsHash,
          nonce: parsed.nonce.toString(),
          deadline: prepared.deadline,
          signature: parsed.signature,
        })
        .returning();
    } catch (error) {
      if (
        isUniqueViolation(error, ["pool_signed_approvals_signer_nonce_key"])
      ) {
        throw new ApiError(409, "APPROVAL_USED");
      }
      throw error;
    }
    if (!row) throw new Error("signed pool approval insert returned no row");
    await audit(tx, {
      actorUserId: input.userId,
      action: "pool_approval.signed",
      objectType: "koperasi",
      objectId: input.koperasiId,
      meta: {
        subjectId: input.subjectId,
        subjectKind: input.subjectKind,
        approval: input.action,
        signer: signerRole,
      },
    });
    return { approval: row };
  });
}

/**
 * The signatures that carry a subject's action to the pool: the live ones (no
 * job carries them yet, and enough time is left on them for the pool to mine
 * the call, as `signPoolApproval` counts), a manager's before a supervisor's
 * (the order the pool checks them in). A signature that ran out is left out, so
 * a signer who signed again is served with the new one only.
 *
 * For an action that takes a manager's and a supervisor's signature, it throws
 * unless there is exactly one live signature per role: a call to the pool with
 * fewer, or with two of a role, would revert.
 */
export async function signaturesFor(
  db: Db,
  clock: Clock,
  subjectId: string,
  action: PoolApprovalAction,
): Promise<PoolSignedApprovalRow[]> {
  const { rows, complete } = await loadSignatures(db, clock, subjectId, action);
  if (!complete) {
    throw new Error(
      `${action} needs one live signature per role, found ${rows.map((row) => row.signerRole).join(", ") || "none"}`,
    );
  }
  return rows;
}

/**
 * Like `signaturesFor`, but undefined while an action that takes a manager's
 * and a supervisor's signature does not hold one live signature per role yet:
 * the check a route makes after each signature to know whether the call is
 * ready to queue.
 */
export async function completeSignatures(
  db: Db,
  clock: Clock,
  subjectId: string,
  action: PoolApprovalAction,
): Promise<PoolSignedApprovalRow[] | undefined> {
  const { rows, complete } = await loadSignatures(db, clock, subjectId, action);
  return complete ? rows : undefined;
}

/** The live signatures of a subject's action, in the order the pool checks them, and whether the action has all it needs. */
async function loadSignatures(
  db: Db,
  clock: Clock,
  subjectId: string,
  action: PoolApprovalAction,
): Promise<{ rows: PoolSignedApprovalRow[]; complete: boolean }> {
  const liveUntil = new Date(clock.nowMs() + MIN_DEADLINE_LEFT_S * 1000);
  const rows = await db
    .select()
    .from(poolSignedApprovals)
    .where(
      and(
        eq(poolSignedApprovals.subjectId, subjectId),
        eq(poolSignedApprovals.action, action),
        isNull(poolSignedApprovals.consumedByJobId),
        isNull(poolSignedApprovals.voidedAt),
        gt(poolSignedApprovals.deadline, liveUntil),
      ),
    )
    .orderBy(asc(poolSignedApprovals.createdAt));
  const spec: ActionSpec = ACTIONS[action];
  const complete =
    !spec.positional ||
    (rows.length === spec.roles.length &&
      spec.roles.every(
        (role) => rows.filter((row) => row.signerRole === role).length === 1,
      ));
  rows.sort(
    (a, b) =>
      spec.roles.indexOf(a.signerRole as RequiredRole) -
      spec.roles.indexOf(b.signerRole as RequiredRole),
  );
  return { rows, complete };
}

/**
 * Marks the signatures as carried by the pool call `jobId`. Call it with the
 * transaction that queues the job. Fails with 409 `STALE_DATA` when one is
 * already carried (or voided since it was read): a signature goes into one
 * call only.
 */
export async function consumeSignatures(
  tx: Db,
  ids: readonly string[],
  jobId: string,
): Promise<void> {
  if (ids.length === 0) return;
  const marked = await tx
    .update(poolSignedApprovals)
    .set({ consumedByJobId: jobId })
    .where(
      and(
        inArray(poolSignedApprovals.id, [...ids]),
        isNull(poolSignedApprovals.consumedByJobId),
        isNull(poolSignedApprovals.voidedAt),
      ),
    )
    .returning({ id: poolSignedApprovals.id });
  if (marked.length !== ids.length) {
    // Another request voided or used the signature first: the caller signs again.
    throw new ApiError(409, "STALE_DATA");
  }
}
