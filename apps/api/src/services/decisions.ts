import {
  IcsResultSchema,
  koperasiPoolAbi,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import type { ApplicationRow } from "../auth/guards";
import type { Clock } from "../clock";
import { decryptJson, encryptJson, sha256Hex } from "../crypto";
import type { Db } from "../db/client";
import {
  applications,
  creditReviews,
  creditScores,
  decisions,
  fieldVisits,
  koperasi,
  relayerJobs,
  signedApprovals,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import {
  type ApprovalContext,
  type PreparedApproval,
  prepareApproval,
} from "./approvals";
import {
  MIN_DEADLINE_LEFT_S,
  requiredSignersOf,
  type SignerKind,
} from "./approve-job";
import { audit } from "./audit";
import { commitWithId } from "./commitments";
import { requireAllConsents } from "./consents";
import { supersedeOpenDecisions } from "./decision-state";
import { latestVisitFlags } from "./field-visits";
import { currentSignedScoreOf } from "./signed-score";

/** The principal of an approved loan, in rupiah. */
export const MIN_PRINCIPAL = 2_000_000;
export const MAX_PRINCIPAL = 25_000_000;
export const MIN_TERM_WEEKS = 2;
export const MAX_TERM_WEEKS = 12;
/** Why a principal above the recommendation is approved: at least this many characters. */
export const MIN_OVERRIDE_REASON = 20;
const BPS = 10_000n;

export interface DecisionInput {
  application: ApplicationRow;
  officerUserId: string;
  principal: number;
  termWeeks: number;
  reason: string;
  overrideReason?: string | undefined;
}

export interface DecisionContext extends ApprovalContext {
  client: PublicClient;
}

export interface DecidedApproval extends PreparedApproval {
  decisionId: string;
  requiredSigners: SignerKind[];
}

const outOfBounds = (): ApiError => new ApiError(422, "DECISION_OUT_OF_BOUNDS");

/** The pool and governance addresses of a koperasi; 409 `POOL_NOT_READY` without them. */
async function poolOf(
  db: Db,
  koperasiId: string,
): Promise<{ pool: Address; governance: Address }> {
  const [row] = await db
    .select({
      pool: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(koperasi)
    .where(eq(koperasi.id, koperasiId));
  if (!row?.pool || !row.governance) throw new ApiError(409, "POOL_NOT_READY");
  return { pool: getAddress(row.pool), governance: getAddress(row.governance) };
}

/**
 * Records the officer's decision to approve an application and prepares the
 * officer's signature of it: the typed data of an `Approve`, which binds the
 * principal, the term, the decision's commitment and the score's digest.
 *
 * The application must be under review (409 `INVALID_STATUS`) with
 *
 * - a current signed score (grade D has none, 422 `GRADE_D`), and
 * - a credit review and a field visit made after that score was computed (the
 *   ones before a reverification do not count).
 *
 * The terms must keep to the pool's own limits, read from the chain: the
 * principal between Rp2 million and Rp25 million, at most the pool's override
 * share of the recommendation, at most the pool's share of its value, and
 * 2 to 12 weeks (422 `DECISION_OUT_OF_BOUNDS`). Above the recommendation an
 * `overrideReason` is needed (422 `OVERRIDE_REASON_REQUIRED`).
 *
 * The decision replaces the open one, unless that one is already on its way
 * to the chain (409 `INVALID_STATUS`); a job the pool refused no longer holds it.
 */
export async function createDecision(
  ctx: DecisionContext,
  input: DecisionInput,
): Promise<DecidedApproval> {
  const { application, officerUserId, principal, termWeeks } = input;
  if (application.status !== "under_review") {
    throw new ApiError(409, "INVALID_STATUS");
  }
  const { pool, governance } = await poolOf(ctx.db, application.koperasiId);
  const [params, poolValue] = await Promise.all([
    ctx.client.readContract({
      address: governance,
      abi: poolGovernanceAbi,
      functionName: "getParams",
    }),
    ctx.client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "poolValue",
    }),
  ]);

  return ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`decision:${application.id}`}))`,
    );
    const [current] = await tx
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, application.id));
    if (current?.status !== "under_review") {
      throw new ApiError(409, "INVALID_STATUS");
    }
    // A consent revoked since the score was computed ends the decision here.
    await requireAllConsents(tx, application.borrowerId);

    const [score] = await tx
      .select({
        createdAt: creditScores.createdAt,
        result: creditScores.result,
      })
      .from(creditScores)
      .where(
        and(
          eq(creditScores.applicationId, application.id),
          isNull(creditScores.supersededAt),
        ),
      );
    if (!score) throw new ApiError(409, "INVALID_STATUS");
    if (IcsResultSchema.parse(score.result).grade === "D") {
      throw new ApiError(422, "GRADE_D");
    }
    const signed = await currentSignedScoreOf(tx, ctx.clock, application.id);
    if (!signed) throw new ApiError(409, "INVALID_STATUS");
    // Only what the officer did after the score was computed counts.
    const [review] = await tx
      .select({ id: creditReviews.id })
      .from(creditReviews)
      .where(
        and(
          eq(creditReviews.applicationId, application.id),
          gt(creditReviews.createdAt, score.createdAt),
        ),
      )
      .limit(1);
    const [visit] = await tx
      .select({ id: fieldVisits.id })
      .from(fieldVisits)
      .where(
        and(
          eq(fieldVisits.applicationId, application.id),
          gt(fieldVisits.createdAt, score.createdAt),
        ),
      )
      .limit(1);
    if (!review || !visit) throw new ApiError(409, "INVALID_STATUS");

    // A job on its way holds the decision; one the pool refused lets go of it.
    const [open] = await tx
      .select({ jobStatus: relayerJobs.status })
      .from(decisions)
      .innerJoin(relayerJobs, eq(relayerJobs.id, decisions.relayerJobId))
      .where(
        and(
          eq(decisions.applicationId, application.id),
          eq(decisions.status, "open"),
        ),
      );
    if (open && open.jobStatus !== "reverted") {
      throw new ApiError(409, "INVALID_STATUS");
    }

    // The pool checks the very same bounds, in token units.
    const principalUnits = toUnits(principal);
    const limitUnits = signed.score.recommendedLimit;
    if (
      principal < MIN_PRINCIPAL ||
      principal > MAX_PRINCIPAL ||
      termWeeks < MIN_TERM_WEEKS ||
      termWeeks > MAX_TERM_WEEKS ||
      principalUnits * BPS > limitUnits * BigInt(params.maxOverrideBps) ||
      principalUnits * BPS > poolValue * BigInt(params.maxLoanBps)
    ) {
      throw outOfBounds();
    }
    const override = principalUnits > limitUnits;
    const overrideReason = input.overrideReason?.trim();
    if (override && (overrideReason?.length ?? 0) < MIN_OVERRIDE_REASON) {
      throw new ApiError(422, "OVERRIDE_REASON_REQUIRED");
    }

    const reasonHash = sha256Hex(input.reason);
    // The override reason is committed too, when there is one.
    const commitment = await commitWithId(
      tx,
      ctx.config,
      application.id,
      "decision",
      {
        kind: "approve",
        principal,
        termWeeks,
        reasonHash,
        ...(override && overrideReason
          ? { overrideReasonHash: sha256Hex(overrideReason) }
          : {}),
      },
    );
    await supersedeOpenDecisions(tx, application.id);
    const [row] = await tx
      .insert(decisions)
      .values({
        applicationId: application.id,
        kind: "approve",
        principal,
        termWeeks,
        reasonHash,
        reasonEnc: encryptJson(ctx.config.columnKey, input.reason),
        overrideReason: override ? (overrideReason ?? null) : null,
        decidedBy: officerUserId,
        commitmentId: commitment.id,
        signedScoreId: signed.id,
        // Frozen here, from the limit as it stands now. Should the pool's
        // parameters change before the approve is mined, the pool reverts it
        // (whichever way the limit moved), and deciding again recomputes this.
        managerRequired: principalUnits > params.singleApprovalLimit,
        status: "open",
      })
      .returning({
        id: decisions.id,
        managerRequired: decisions.managerRequired,
      });
    if (!row) throw new Error("decision insert returned no row");
    await audit(tx, {
      actorUserId: officerUserId,
      action: "decision.recorded",
      objectType: "application",
      objectId: application.id,
      // No amounts: they are not needed to find the record.
      meta: {
        applicationId: application.id,
        decisionId: row.id,
        kind: "approve",
        override,
      },
    });
    const prepared = await prepareApproval(
      { ...ctx, db: tx },
      {
        applicationId: application.id,
        userId: officerUserId,
        action: "Approve",
      },
    );
    return {
      ...prepared,
      decisionId: row.id,
      requiredSigners: requiredSignersOf(row.managerRequired),
    };
  });
}

export interface DecisionView {
  decision: {
    id: string;
    kind: string;
    principal: number;
    termWeeks: number;
    status: string;
    /** The officer's written reason, decrypted (null for a decision made before it was kept). */
    reason: string | null;
    overrideReason: string | null;
    /** The `approve` job, once every signature is in. */
    jobId: string | null;
    createdAt: string;
  };
  /**
   * Which signatures the decision holds: `signed` while one is live and still
   * valid (or already sent), with the time the signature runs out. A signer
   * whose signature ran out signs again.
   */
  signatures: Record<SignerKind, { signed: boolean; expiresAt: string | null }>;
  requiredSigners: SignerKind[];
  /** The flags of the latest field visit (such as `FAR_FROM_BUSINESS`), for the signers to weigh. */
  fieldVisitFlags: string[];
}

/** The latest decision of an application and who has signed it; 404 when there is none. */
export async function viewDecision(
  db: Db,
  clock: Clock,
  columnKey: Uint8Array,
  applicationId: string,
): Promise<DecisionView> {
  const [row] = await db
    .select()
    .from(decisions)
    .where(
      and(
        eq(decisions.applicationId, applicationId),
        eq(decisions.kind, "approve"),
      ),
    )
    .orderBy(desc(decisions.createdAt), desc(decisions.id))
    .limit(1);
  if (!row) throw new NotFound();
  const live = await db
    .select()
    .from(signedApprovals)
    .where(
      and(
        eq(signedApprovals.decisionId, row.id),
        isNull(signedApprovals.supersededAt),
      ),
    );
  const now = clock.nowMs();
  const signatureOf = (
    role: SignerKind,
  ): { signed: boolean; expiresAt: string | null } => {
    const held = live.find((signature) => signature.signerRole === role);
    return {
      signed:
        held !== undefined &&
        (held.consumedByJobId !== null ||
          held.deadline.getTime() > now + MIN_DEADLINE_LEFT_S * 1000),
      expiresAt: held?.deadline.toISOString() ?? null,
    };
  };
  return {
    decision: {
      id: row.id,
      kind: row.kind,
      principal: row.principal,
      termWeeks: row.termWeeks,
      status: row.status,
      reason: row.reasonEnc
        ? decryptJson<string>(columnKey, row.reasonEnc)
        : null,
      overrideReason: row.overrideReason,
      jobId: row.relayerJobId,
      createdAt: row.createdAt.toISOString(),
    },
    signatures: {
      officer: signatureOf("officer"),
      manager: signatureOf("manager"),
    },
    requiredSigners: requiredSignersOf(row.managerRequired),
    fieldVisitFlags: await latestVisitFlags(db, applicationId),
  };
}
