import { randomBytes } from "node:crypto";
import { poolGovernanceAbi, toUnits, UNITS_PER_RUPIAH } from "@lokartha/shared";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  isHex,
  keccak256,
  type PublicClient,
  recoverTypedDataAddress,
  toHex,
} from "viem";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { encryptJson, sha256Hex } from "../crypto";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  APPROVAL_ACTIONS,
  applications,
  creditScores,
  koperasi,
  koperasiMembers,
  preparedApprovals,
  signedApprovals,
  signedScores,
  users,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import type { JobHandler } from "../relayer/handlers";
import { enqueue, type JobKind, toJson } from "../relayer/jobs";
import {
  approveParamsHash,
  type DecisionFacts,
  enqueueApproveIfComplete,
  loadDecision,
  loadOpenDecision,
  MIN_DEADLINE_LEFT_S,
  requiredSignersOf,
  type SignerKind,
} from "./approve-job";
import { audit } from "./audit";
import { commit } from "./commitments";
import { requireAllConsents } from "./consents";
import { supersedeOpenDecisions } from "./decision-state";
import { latestVisitFlags } from "./field-visits";
import {
  isRecoveryAction,
  RECOVERY_SPECS,
  type RecoveryAction,
  type RecoveryParams,
  recoveryParamsHash,
  requireOpenToRecovery,
  validParams,
} from "./loan-recovery";

export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];
export type SignedApprovalRow = typeof signedApprovals.$inferSelect;

/** How long an officer has to sign what the API prepared, and the pool to take it. */
export const APPROVAL_TTL_S = 15 * 60;
/** A preparation with less time left than this is not handed out again: the officer could not sign it in time. */
export const APPROVAL_REUSE_MARGIN_S = 5 * 60;
export const MIN_REASON_LENGTH = 10;
export const MAX_REASON_LENGTH = 500;
const NONCE_BYTES = 32;
const MAX_UINT256 = 2n ** 256n - 1n;
const DECIMAL = /^\d{1,78}$/;

/** The pool governance's `SignerRole` values of the two signers of an approve. */
const SIGNER_ROLE: Record<SignerKind, number> = { officer: 1, manager: 2 };
const SIGNATURE_BYTES = 65;

/** The EIP-712 domain name and version of a pool's governance, as the contract defines them. */
const DOMAIN = { name: "Lokartha Pool Governance", version: "1" } as const;
const APPROVAL_TYPES = {
  Approval: [
    { name: "pool", type: "address" },
    { name: "action", type: "uint8" },
    { name: "subject", type: "bytes32" },
    { name: "paramsHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

interface ActionSpec {
  /** The contract's `Action` enum value. */
  code: number;
  /** The application statuses the action may start from. */
  from: readonly string[];
  /** The status after the pool confirmed it. */
  to: string;
  /** The queue job kind, and the pool function and event behind it. */
  job: JobKind;
  poolFunction: string;
  event: string;
  /** Reject, reverify and restructure carry a written reason, committed on chain. */
  reason?: "reject" | "reverify" | "restructure";
  /** The event argument that holds the reason's commitment. */
  commitmentArg?: string;
  audit: string;
}

const ACTIONS = {
  StartReview: {
    code: 0,
    from: ["submitted"],
    to: "under_review",
    job: "startReview",
    poolFunction: "startReview",
    event: "ReviewStarted",
    audit: "application.review_started",
  },
  Approve: {
    code: 1,
    from: ["under_review"],
    to: "approved",
    job: "approve",
    poolFunction: "approve",
    event: "LoanApproved",
    audit: "application.approved",
  },
  Reject: {
    code: 2,
    from: ["submitted", "under_review"],
    to: "rejected",
    job: "reject",
    poolFunction: "reject",
    event: "LoanRejected",
    reason: "reject",
    commitmentArg: "decisionCommitment",
    audit: "application.rejected",
  },
  Reverify: {
    code: 3,
    from: ["under_review"],
    to: "under_review",
    job: "reverify",
    poolFunction: "requestReverification",
    event: "ReverificationRequested",
    reason: "reverify",
    commitmentArg: "reasonCommitment",
    audit: "application.reverification_requested",
  },
  Cancel: {
    code: 4,
    from: ["approved"],
    to: "cancelled",
    job: "cancel",
    poolFunction: "cancel",
    event: "LoanCancelled",
    audit: "application.cancelled",
  },
  Restructure: {
    ...RECOVERY_SPECS.Restructure,
    reason: "restructure",
    commitmentArg: "reasonCommitment",
  },
  MarkDefault: RECOVERY_SPECS.MarkDefault,
  WriteDown: RECOVERY_SPECS.WriteDown,
} as const satisfies Record<ApprovalAction, ActionSpec>;

export function isApprovalAction(value: string): value is ApprovalAction {
  return (APPROVAL_ACTIONS as readonly string[]).includes(value);
}

/** Whether the action carries a written reason (reject and reverify). */
export const needsReason = (action: ApprovalAction): boolean =>
  "reason" in ACTIONS[action];

export interface ApprovalContext {
  db: Db;
  config: Pick<ApiConfig, "columnKey" | "chain">;
  clock: Clock;
  /** Reads the signer's role from the pool's governance. */
  client: PublicClient;
}

/** The typed data of one approval, as viem signs and recovers it. */
export interface ApprovalTypedData {
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: Address;
  };
  types: typeof APPROVAL_TYPES;
  primaryType: "Approval";
  message: {
    pool: Address;
    action: number;
    subject: Hex;
    paramsHash: Hex;
    nonce: bigint;
    deadline: bigint;
  };
}

const rupiah = (amount: number): string =>
  `Rp${amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;

/** What each field-visit flag tells a signer, in plain Indonesian. */
const VISIT_FLAG_TEXT: Record<string, string> = {
  FAR_FROM_BUSINESS: "kunjungan tercatat jauh dari lokasi usaha",
  NO_BUSINESS_LOCATION: "lokasi usaha belum tercatat",
  LOW_GPS_ACCURACY: "akurasi GPS kunjungan rendah",
  DUPLICATE_PHOTO: "foto kunjungan pernah dipakai",
};

/** The visit's flags as a trailing note, empty when there are none. */
const visitNote = (flags: readonly string[]): string =>
  flags.length === 0
    ? ""
    : `. Catatan kunjungan: ${flags.map((flag) => VISIT_FLAG_TEXT[flag] ?? flag).join(", ")}`;

/** One plain-Indonesian sentence of what the signer is about to approve. */
function summaryOf(
  action: ApprovalAction,
  application: { amount: number; tenorWeeks: number },
  reason: string | undefined,
  decision: ApprovedTerms | undefined,
  visitFlags: readonly string[],
  recovery: RecoveryParams,
): string {
  const loan = `pengajuan ${rupiah(application.amount)} untuk ${application.tenorWeeks} minggu`;
  switch (action) {
    case "StartReview":
      return `Mulai meninjau ${loan}`;
    case "Approve":
      if (!decision) throw new Error("an approve summary needs its decision");
      return `Setujui pinjaman ${rupiah(decision.principal)} untuk ${decision.termWeeks} minggu (grade ${decision.grade}, rekomendasi ${rupiah(decision.recommendedLimit)})${visitNote(visitFlags)}`;
    case "Reject":
      return `Tolak ${loan}, alasan: ${reason}`;
    case "Reverify":
      return `Minta verifikasi ulang bukti ${loan}, alasan: ${reason}`;
    case "Cancel":
      return `Batalkan ${loan} yang sudah disetujui`;
    case "Restructure":
      return `Restrukturisasi ${loan} menjadi ${recovery.newWeeks} minggu, alasan: ${reason}`;
    case "MarkDefault":
      return `Tetapkan ${loan} sebagai gagal bayar`;
    case "WriteDown":
      return `Hapus buku ${rupiah(recovery.amount ?? 0)} dari pokok ${loan}`;
  }
}

/** What an approve says about the loan: the officer's terms next to the recommendation. */
export interface ApprovedTerms {
  principal: number;
  termWeeks: number;
  grade: string;
  recommendedLimit: number;
}

const GRADES = ["A", "B", "C"] as const;

const termsOf = (decision: DecisionFacts): ApprovedTerms => ({
  principal: decision.principal,
  termWeeks: decision.termWeeks,
  grade: GRADES[decision.score.grade] ?? "?",
  recommendedLimit: Number(decision.score.recommendedLimit / UNITS_PER_RUPIAH),
});

export interface ApprovalParams {
  pool: Address;
  governance: Address;
  loanId: Hex;
  paramsHash: Hex;
  nonce: bigint;
  deadline: bigint;
  application: { amount: number; tenorWeeks: number };
  /** The written reason of a reject or reverify. */
  reason?: string;
  /** The terms of an approve. */
  decision?: ApprovedTerms;
  /** The flags of the latest field visit, shown with an approve. */
  fieldVisitFlags?: readonly string[];
  /** The term of a restructure or the amount of a write-down. */
  recovery?: RecoveryParams;
}

/**
 * The `Approval` typed data an officer signs for `action`, under the domain
 * of the pool's own governance, with the sentence that says what it does.
 */
export function approvalTypedData(
  ctx: Pick<ApprovalContext, "config">,
  action: ApprovalAction,
  params: ApprovalParams,
): { typedData: ApprovalTypedData; summary: string } {
  return {
    typedData: {
      domain: {
        ...DOMAIN,
        chainId: ctx.config.chain.chainId,
        verifyingContract: params.governance,
      },
      types: APPROVAL_TYPES,
      primaryType: "Approval",
      message: {
        pool: params.pool,
        action: ACTIONS[action].code,
        subject: params.loanId,
        paramsHash: params.paramsHash,
        nonce: params.nonce,
        deadline: params.deadline,
      },
    },
    summary: summaryOf(
      action,
      params.application,
      params.reason,
      params.decision,
      params.fieldVisitFlags ?? [],
      params.recovery ?? {},
    ),
  };
}

/** `keccak256(abi.encode(commitment))`: the params hash of reject and reverify. */
const commitmentParamsHash = (commitment: Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }], [commitment]));

const ZERO_HASH: Hex = `0x${"00".repeat(32)}`;

export interface PreparedApproval {
  /** JSON for the wallet: the uint256 values are decimal strings. */
  typedData: unknown;
  summary: string;
  nonce: string;
  deadline: string;
}

interface ApplicationFacts {
  id: string;
  borrowerId: string;
  koperasiId: string;
  applicationRef: string;
  amount: number;
  tenorWeeks: number;
  status: string;
  pool: Address;
  governance: Address;
}

/** The application with the pool it is on; 409 `POOL_NOT_READY` without one. */
async function factsOf(
  tx: Db,
  applicationId: string,
): Promise<ApplicationFacts> {
  const [row] = await tx
    .select({
      id: applications.id,
      borrowerId: applications.borrowerId,
      koperasiId: applications.koperasiId,
      applicationRef: applications.applicationRef,
      amount: applications.amount,
      tenorWeeks: applications.tenorWeeks,
      status: applications.status,
      pool: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(applications)
    .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
    .where(eq(applications.id, applicationId));
  if (!row) throw new Error("an approval names an unknown application");
  if (!row.pool || !row.governance) throw new ApiError(409, "POOL_NOT_READY");
  return {
    ...row,
    pool: getAddress(row.pool),
    governance: getAddress(row.governance),
  };
}

function requireStatus(action: ApprovalAction, status: string): void {
  if (!(ACTIONS[action].from as readonly string[]).includes(status)) {
    throw new ApiError(409, "INVALID_STATUS");
  }
}

const serializable = (typedData: ApprovalTypedData): unknown =>
  toJson(typedData);

/** Whether a term or an amount was sent, which only a restructure or a write-down takes. */
const hasParams = (params: RecoveryParams): boolean =>
  params.newWeeks !== undefined || params.amount !== undefined;

const mismatch = (): ApiError => new ApiError(422, "APPROVAL_SIGNER_MISMATCH");

/**
 * The role `userId` signs a decision as: the first role the decision still
 * needs that the user holds in the koperasi. Any active officer of the koperasi
 * may sign as the officer, not only the one who decided: the contract asks for
 * an Officer, not for a particular one. 422 `APPROVAL_SIGNER_MISMATCH`
 * when they hold none of the needed roles (a manager, below the single-approval
 * limit), and 409 `APPROVAL_USED` when those roles already signed.
 */
async function signerRoleOf(
  tx: Db,
  koperasiId: string,
  userId: string,
  decision: DecisionFacts,
  usableUntil: Date,
): Promise<SignerKind> {
  const memberships = await tx
    .select({ role: koperasiMembers.role })
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.userId, userId),
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(koperasiMembers.role, ["koperasi_officer", "koperasi_manager"]),
      ),
    );
  const held = new Set<SignerKind>(
    memberships.map((row) =>
      row.role === "koperasi_officer" ? "officer" : "manager",
    ),
  );
  const eligible = requiredSignersOf(decision.managerRequired).filter((kind) =>
    held.has(kind),
  );
  if (eligible.length === 0) throw mismatch();
  // A role is taken while its live signature has time left; a signature about
  // to run out is not worth waiting for, so its signer signs again.
  const signed = await tx
    .select({ role: signedApprovals.signerRole })
    .from(signedApprovals)
    .where(
      and(
        eq(signedApprovals.decisionId, decision.id),
        isNull(signedApprovals.supersededAt),
        gt(signedApprovals.deadline, usableUntil),
      ),
    );
  const taken = new Set(signed.map((row) => row.role));
  const next = eligible.find((kind) => !taken.has(kind));
  if (!next) throw new ApiError(409, "APPROVAL_USED");
  return next;
}

/**
 * Prepares the approval of `action` for the officer `userId`: the typed data
 * to sign, what it says in plain words, and the nonce and deadline it holds.
 * The values are stored, so the signature is accepted only for exactly these.
 * Reject, reverify and restructure need a `reason` (a salted commitment of it
 * goes on chain; the typed data binds that commitment). A restructure also
 * needs its `newWeeks`, a write-down its `amount` (Rupiah): anything else is a
 * 400 `INVALID_REQUEST`.
 *
 * 409 `INVALID_STATUS` unless the application is in a status the action may
 * start from and, for restructure, default and write-down, the loan on chain
 * is open to it (days past due, restructures so far, remaining principal),
 * and 409 `POOL_NOT_READY` when its koperasi has no pool.
 */
export async function prepareApproval(
  ctx: ApprovalContext,
  input: {
    applicationId: string;
    userId: string;
    action: ApprovalAction;
    reason?: string;
    params?: RecoveryParams;
  },
): Promise<PreparedApproval> {
  const { action, userId } = input;
  const spec: ActionSpec = ACTIONS[action];
  const params = input.params ?? {};
  const wantsReason = spec.reason !== undefined;
  if (wantsReason !== (input.reason !== undefined)) {
    throw new ApiError(400, "INVALID_REQUEST");
  }
  if (
    isRecoveryAction(action) ? !validParams(action, params) : hasParams(params)
  ) {
    throw new ApiError(400, "INVALID_REQUEST");
  }
  const now = new Date(ctx.clock.nowMs());
  const reusableUntil = new Date(
    now.getTime() + APPROVAL_REUSE_MARGIN_S * 1000,
  );
  const reasonHash =
    input.reason === undefined ? null : sha256Hex(input.reason);

  return ctx.db.transaction(async (tx) => {
    // One preparation at a time per officer, application and action.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`prepare:${input.applicationId}:${userId}:${action}`}))`,
    );
    const facts = await factsOf(tx, input.applicationId);
    requireStatus(action, facts.status);
    const loanId = loanIdOf(facts.applicationRef);
    // Restructure, default and write-down rest on the loan as the pool has it.
    const recovery = isRecoveryAction(action) ? action : undefined;
    const chainLoan = recovery
      ? await requireOpenToRecovery(
          ctx.client,
          facts.pool,
          loanId,
          recovery,
          params,
        )
      : undefined;
    // A restructure's reason is committed per restructure, so repeating a
    // reason does not repeat its commitment. Asking again gives the same one.
    let commitment: Hex | null =
      action === "Restructure"
        ? await commit(tx, ctx.config, facts.id, "decision", {
            kind: spec.reason,
            reasonHash,
            restructureCount: chainLoan?.restructureCount ?? 0,
          })
        : null;
    const recoveryHash = recovery
      ? recoveryParamsHash(recovery, params, commitment)
      : undefined;
    // An approve is prepared for the open decision, as the role the user signs it in.
    const decision =
      action === "Approve" ? await loadOpenDecision(tx, facts.id) : undefined;
    let signerRole: SignerKind = "officer";
    if (decision) {
      // Serialized with the last signature of the decision, which reads these rows.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`approve:${decision.id}`}))`,
      );
      const current = await loadDecision(tx, decision.id);
      if (current.status !== "open" || current.relayerJobId !== null) {
        throw new ApiError(409, "INVALID_STATUS");
      }
      signerRole = await signerRoleOf(
        tx,
        facts.koperasiId,
        userId,
        decision,
        reusableUntil,
      );
      // Signing again replaces the signature of this role that ran out.
      await tx
        .update(signedApprovals)
        .set({ supersededAt: now })
        .where(
          and(
            eq(signedApprovals.decisionId, decision.id),
            eq(signedApprovals.signerRole, signerRole),
            isNull(signedApprovals.supersededAt),
          ),
        );
    }

    // Asking again for the same thing gives the same typed data, until it is
    // used or nearly expired: no new nonce, no new commitment version.
    const [open] = await tx
      .select()
      .from(preparedApprovals)
      .where(
        and(
          eq(preparedApprovals.applicationId, facts.id),
          eq(preparedApprovals.userId, userId),
          eq(preparedApprovals.action, action),
          reasonHash === null
            ? isNull(preparedApprovals.reasonHash)
            : eq(preparedApprovals.reasonHash, reasonHash),
          eq(preparedApprovals.signerRole, signerRole),
          decision
            ? eq(preparedApprovals.decisionId, decision.id)
            : isNull(preparedApprovals.decisionId),
          recoveryHash === undefined
            ? undefined
            : eq(preparedApprovals.paramsHash, recoveryHash),
          isNull(preparedApprovals.usedAt),
          gt(preparedApprovals.deadline, reusableUntil),
        ),
      )
      .orderBy(desc(preparedApprovals.createdAt))
      .limit(1);

    let row = open;
    if (!row) {
      if (spec.reason && commitment === null) {
        commitment = await commit(tx, ctx.config, facts.id, "decision", {
          kind: spec.reason,
          reasonHash,
        });
      }
      const nowS = Math.floor(now.getTime() / 1000);
      [row] = await tx
        .insert(preparedApprovals)
        .values({
          applicationId: facts.id,
          userId,
          action,
          nonce: BigInt(toHex(randomBytes(NONCE_BYTES))).toString(),
          paramsHash:
            recoveryHash ??
            (decision
              ? approveParamsHash(decision)
              : commitment
                ? commitmentParamsHash(commitment)
                : ZERO_HASH),
          commitment,
          actionParams: recovery && hasParams(params) ? params : null,
          reasonHash,
          reasonEnc:
            input.reason === undefined
              ? null
              : encryptJson(ctx.config.columnKey, input.reason),
          signerRole,
          decisionId: decision?.id ?? null,
          deadline: new Date((nowS + APPROVAL_TTL_S) * 1000),
        })
        .returning();
      await audit(tx, {
        actorUserId: userId,
        action: "approval.prepared",
        objectType: "application",
        objectId: facts.id,
        meta: { applicationId: facts.id, approval: action },
      });
    }
    if (!row) throw new Error("prepared approval insert returned no row");
    const deadline = BigInt(Math.floor(row.deadline.getTime() / 1000));
    const { typedData, summary } = approvalTypedData(ctx, action, {
      pool: facts.pool,
      governance: facts.governance,
      loanId,
      paramsHash: row.paramsHash as Hex,
      nonce: BigInt(row.nonce),
      deadline,
      application: facts,
      recovery: params,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(decision
        ? {
            decision: termsOf(decision),
            fieldVisitFlags: await latestVisitFlags(tx, facts.id),
          }
        : {}),
    });
    return {
      typedData: serializable(typedData),
      summary,
      nonce: row.nonce,
      deadline: deadline.toString(),
    };
  });
}

/** The signer the signature recovers to, or undefined for a malformed one. */
async function recoverSigner(
  typedData: ApprovalTypedData,
  signature: Hex,
): Promise<Address | undefined> {
  try {
    return getAddress(
      await recoverTypedDataAddress({ ...typedData, signature }),
    );
  } catch {
    return undefined;
  }
}

/** What `verifyApproval` did with a signature. */
export interface VerifiedApproval {
  approval: SignedApprovalRow;
  /** The pool call that carries it; null while an approve waits for another signer. */
  jobId: string | null;
  /** The signers an approve still needs. */
  pending: SignerKind[];
}

/**
 * Verifies the signature of a prepared approval and queues the pool call.
 * This is the custody guard: nothing reaches the chain unless
 *
 * 1. it matches what was prepared for this user, once, before its deadline
 *    (404 when none was ever prepared, 409 `APPROVAL_USED` for a replay and
 *    409 `APPROVAL_EXPIRED` past the deadline),
 * 2. the application is still in a status the action may start from
 *    (409 `INVALID_STATUS`), and an approve's decision is still open,
 * 3. the signature recovers, over typed data rebuilt from the database, to the
 *    wallet bound to the logged-in user (never to an address from the
 *    request), and
 * 4. that wallet holds the role it was prepared for (an Officer, or for an
 *    approve a Manager too) in the pool's governance on chain
 *    (422 `APPROVAL_SIGNER_MISMATCH` for both).
 *
 * The signature is stored with the pool call that carries it. An approve
 * carries the signatures of every signer it needs, so its call is queued by
 * the last of them; until then `pending` names who is missing.
 */
export async function verifyApproval(
  ctx: ApprovalContext,
  input: {
    applicationId: string;
    userId: string;
    action: ApprovalAction;
    nonce: string;
    signature: string;
  },
): Promise<VerifiedApproval> {
  const { action, userId } = input;
  const spec: ActionSpec = ACTIONS[action];
  if (!DECIMAL.test(input.nonce) || BigInt(input.nonce) > MAX_UINT256) {
    throw new ApiError(400, "INVALID_REQUEST");
  }
  const nonce = BigInt(input.nonce);
  if (
    !isHex(input.signature) ||
    input.signature.length !== 2 + SIGNATURE_BYTES * 2
  ) {
    throw mismatch();
  }
  const signature: Hex = input.signature;
  const now = new Date(ctx.clock.nowMs());

  const [prepared] = await ctx.db
    .select()
    .from(preparedApprovals)
    .where(
      and(
        eq(preparedApprovals.applicationId, input.applicationId),
        eq(preparedApprovals.userId, userId),
        eq(preparedApprovals.action, action),
        eq(preparedApprovals.nonce, nonce.toString()),
      ),
    );
  // Never prepared for this officer, action and application: nothing to find.
  if (!prepared) throw new NotFound();
  if (prepared.usedAt !== null) throw new ApiError(409, "APPROVAL_USED");
  // One that is about to run out would not last until the pool mines it.
  const lastUsable = new Date(now.getTime() + MIN_DEADLINE_LEFT_S * 1000);
  if (prepared.deadline <= lastUsable) {
    throw new ApiError(409, "APPROVAL_EXPIRED");
  }
  const facts = await factsOf(ctx.db, input.applicationId);
  requireStatus(action, facts.status);

  const loanId = loanIdOf(facts.applicationRef);
  // The chain may have moved since the preparation (a payment can cure the
  // days past due): the loan must still be open to the action.
  const params: RecoveryParams = prepared.actionParams ?? {};
  const recovery = isRecoveryAction(action) ? action : undefined;
  if (recovery) {
    await requireOpenToRecovery(
      ctx.client,
      facts.pool,
      loanId,
      recovery,
      params,
    );
  }
  const decision = prepared.decisionId
    ? await loadDecision(ctx.db, prepared.decisionId)
    : undefined;
  if (
    action === "Approve" &&
    (decision?.status !== "open" || decision.relayerJobId !== null)
  ) {
    throw new ApiError(409, "INVALID_STATUS");
  }
  let paramsHash = ZERO_HASH;
  if (recovery) {
    paramsHash = recoveryParamsHash(
      recovery,
      params,
      prepared.commitment as Hex | null,
    );
  } else if (decision) paramsHash = approveParamsHash(decision);
  else if (prepared.commitment) {
    paramsHash = commitmentParamsHash(prepared.commitment as Hex);
  }
  if (paramsHash !== prepared.paramsHash) {
    throw new Error("a prepared approval no longer matches its commitment");
  }
  const { typedData } = approvalTypedData(ctx, action, {
    pool: facts.pool,
    governance: facts.governance,
    loanId,
    paramsHash,
    nonce,
    deadline: BigInt(Math.floor(prepared.deadline.getTime() / 1000)),
    application: facts,
    recovery: params,
    ...(decision ? { decision: termsOf(decision) } : {}),
  });

  const signer = await recoverSigner(typedData, signature);
  const [user] = await ctx.db
    .select({ wallet: users.walletAddress })
    .from(users)
    .where(eq(users.id, userId));
  if (!signer || !user?.wallet || getAddress(user.wallet) !== signer) {
    throw mismatch();
  }
  const signerRole = prepared.signerRole as SignerKind;
  const role = await ctx.client.readContract({
    address: facts.governance,
    abi: poolGovernanceAbi,
    functionName: "roleOf",
    args: [signer],
  });
  if (Number(role) !== SIGNER_ROLE[signerRole]) throw mismatch();

  return ctx.db.transaction(async (tx) => {
    // An approve rests on the borrower's consents: a revoked one stops it,
    // and the signature is not consumed.
    if (decision) await requireAllConsents(tx, facts.borrowerId);
    // Once: the first request to mark it used wins.
    const [consumed] = await tx
      .update(preparedApprovals)
      .set({ usedAt: now })
      .where(
        and(
          eq(preparedApprovals.id, prepared.id),
          isNull(preparedApprovals.usedAt),
        ),
      )
      .returning({ id: preparedApprovals.id });
    if (!consumed) throw new ApiError(409, "APPROVAL_USED");

    const officer = {
      signer,
      nonce,
      deadline: BigInt(Math.floor(prepared.deadline.getTime() / 1000)),
      signature,
    };
    // An approve waits for the other signer; the rest are sent at once.
    const job = decision
      ? null
      : await enqueue(tx, {
          kind: spec.job,
          idempotencyKey: `${action}:${facts.id}:${nonce}`,
          sender: "relayer",
          address: facts.pool,
          abi: "koperasiPool",
          functionName: spec.poolFunction,
          args: callArgs(action, loanId, prepared.commitment, params, officer),
          applicationId: facts.id,
        });
    let row: SignedApprovalRow | undefined;
    try {
      [row] = await tx
        .insert(signedApprovals)
        .values({
          applicationId: facts.id,
          action,
          signerUserId: userId,
          signerAddress: signer,
          paramsHash,
          nonce: nonce.toString(),
          deadline: prepared.deadline,
          signature,
          consumedByJobId: job?.id ?? null,
          signerRole,
          decisionId: decision?.id ?? null,
        })
        .returning();
    } catch (error) {
      if (
        isUniqueViolation(error, [
          "signed_approvals_signer_nonce_key",
          "signed_approvals_decision_role_key",
        ])
      ) {
        throw new ApiError(409, "APPROVAL_USED");
      }
      throw error;
    }
    if (!row) throw new Error("signed approval insert returned no row");
    const outcome = decision
      ? await enqueueApproveIfComplete(tx, ctx.clock, decision.id)
      : { jobId: job?.id ?? null, pending: [] };
    await audit(tx, {
      actorUserId: userId,
      action: "approval.signed",
      objectType: "application",
      objectId: facts.id,
      meta: {
        applicationId: facts.id,
        approval: action,
        jobId: outcome.jobId,
        ...(decision ? { signer: signerRole } : {}),
      },
    });
    return { approval: row, ...outcome };
  });
}

/** The arguments of the pool call that carries the officer's approval of `action`. */
function callArgs(
  action: ApprovalAction,
  loanId: Hex,
  commitment: string | null,
  params: RecoveryParams,
  officer: unknown,
): unknown[] {
  switch (action) {
    case "Restructure":
      return [loanId, params.newWeeks, commitment, officer];
    case "WriteDown":
      return [loanId, toUnits(params.amount ?? 0), officer];
    default:
      return commitment ? [loanId, commitment, officer] : [loanId, officer];
  }
}

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runs when the pool call of `action` is confirmed. The pool's own event must
 * name this application's loan id (and, for reject and reverify, the
 * commitment that was sent); then the status moves on and the job is audited.
 * A reverification keeps the status and supersedes the score: the application
 * is scored again from the evidence that follows, and its features open up.
 */
export function approvalConfirmed(
  action: Exclude<ApprovalAction, RecoveryAction>,
): JobHandler {
  const spec: ActionSpec = ACTIONS[action];
  return async (tx, job, receipt) => {
    if (!job.applicationId) throw new Error(`${action} job has no application`);
    const [application] = await tx
      .select({
        applicationRef: applications.applicationRef,
        status: applications.status,
      })
      .from(applications)
      .where(eq(applications.id, job.applicationId));
    if (!application)
      throw new Error(`${action} job names an unknown application`);
    const loanId = loanIdOf(application.applicationRef);
    const pool = getAddress(job.toAddress);
    const sent = Array.isArray(job.args) ? job.args[1] : undefined;
    // Another contract can log any event: only the pool's own counts.
    const event = receipt.logs.find(
      (log) =>
        log.address === pool &&
        log.eventName === spec.event &&
        isRecord(log.args) &&
        lower(log.args.loanId) === loanId &&
        (!spec.commitmentArg ||
          lower(log.args[spec.commitmentArg]) === lower(sent)),
    );
    if (!event) throw new Error(`no matching ${spec.event} event`);

    const [moved] = await tx
      .update(applications)
      .set({ status: spec.to })
      .where(
        and(
          eq(applications.id, job.applicationId),
          inArray(applications.status, [...spec.from]),
        ),
      )
      .returning({ id: applications.id });
    if (!moved) {
      throw new Error(
        `${action} confirmed for an application in ${application.status}`,
      );
    }
    if (action === "Reverify") await supersedeScores(tx, job.applicationId);
    await audit(tx, {
      actorUserId: null,
      action: spec.audit,
      objectType: "application",
      objectId: job.applicationId,
      meta: { applicationId: job.applicationId, jobId: job.id },
    });
  };
}

/**
 * Marks the live ICS score and the live signed score of an application as
 * replaced. The scoring service treats a superseded score as absent, and the
 * features unlock because no live score is left.
 */
async function supersedeScores(tx: Db, applicationId: string): Promise<void> {
  // The database's own clock: the scoring service compares it with the time
  // features were stored, which is the database's `now()` too.
  const mark = sql`now()`;
  // Whatever was decided for the replaced score is void.
  await supersedeOpenDecisions(tx, applicationId);
  await tx
    .update(creditScores)
    .set({ supersededAt: mark })
    .where(
      and(
        eq(creditScores.applicationId, applicationId),
        isNull(creditScores.supersededAt),
      ),
    );
  await tx
    .update(signedScores)
    .set({ supersededAt: mark })
    .where(
      and(
        eq(signedScores.applicationId, applicationId),
        isNull(signedScores.supersededAt),
      ),
    );
}
