import { toUnits } from "@lokartha/shared";
import { and, asc, desc, eq, gt, isNull, sql } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  keccak256,
} from "viem";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import {
  applications,
  chainCommitments,
  decisions,
  koperasi,
  type SIGNER_KINDS,
  signedApprovals,
  signedScores,
} from "../db/schema";
import { ApiError } from "../errors";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";
import { requireAllConsents } from "./consents";
import { supersedeOpenDecisions } from "./decision-state";
import { reviveScore, type ScoreMessage } from "./signed-score";

export type SignerKind = (typeof SIGNER_KINDS)[number];

/**
 * Seconds a signature's deadline must still have to be sent. The relayer may
 * take a while (confirmations, a backlog), and the pool refuses an approval
 * that has run out by the time it is mined.
 */
export const MIN_DEADLINE_LEFT_S = 300;

/** The `Officer` is always needed; the `Manager` too above the single-approval limit. */
export const requiredSignersOf = (managerRequired: boolean): SignerKind[] =>
  managerRequired ? ["officer", "manager"] : ["officer"];

/** An open decision with what its on-chain parameters are made of. */
export interface DecisionFacts {
  id: string;
  applicationId: string;
  /** Rupiah. */
  principal: number;
  termWeeks: number;
  status: string;
  managerRequired: boolean;
  relayerJobId: string | null;
  /** The salted decision commitment the approvals bind. */
  commitment: Hex;
  scoreId: string;
  /** What the factory computes from the score: the approvals bind it too. */
  scoreDigest: Hex;
  score: ScoreMessage;
  attestationIds: Hex[];
  scoreSignature: Hex;
}

/** The decision, its commitment and its signed score, by the ids the decision holds. */
export async function loadDecision(
  db: Db,
  decisionId: string,
): Promise<DecisionFacts> {
  const [row] = await db
    .select({
      decision: decisions,
      commitment: chainCommitments.commitment,
      score: signedScores,
    })
    .from(decisions)
    .innerJoin(
      chainCommitments,
      eq(chainCommitments.id, decisions.commitmentId),
    )
    .innerJoin(signedScores, eq(signedScores.id, decisions.signedScoreId))
    .where(eq(decisions.id, decisionId));
  if (!row) throw new Error("a decision is missing");
  const { decision, score } = row;
  return {
    id: decision.id,
    applicationId: decision.applicationId,
    principal: decision.principal,
    termWeeks: decision.termWeeks,
    status: decision.status,
    managerRequired: decision.managerRequired,
    relayerJobId: decision.relayerJobId,
    commitment: row.commitment as Hex,
    scoreId: score.id,
    scoreDigest: score.digest as Hex,
    score: reviveScore(score.score as Record<string, string | number>),
    attestationIds: score.attestationIds as Hex[],
    scoreSignature: score.signature as Hex,
  };
}

/** The open `approve` decision of an application; 409 `INVALID_STATUS` when there is none. */
export async function loadOpenDecision(
  db: Db,
  applicationId: string,
): Promise<DecisionFacts> {
  const [open] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.applicationId, applicationId),
        eq(decisions.kind, "approve"),
        eq(decisions.status, "open"),
      ),
    );
  if (!open) throw new ApiError(409, "INVALID_STATUS");
  return loadDecision(db, open.id);
}

/**
 * `keccak256(abi.encode(principal, termWeeks, decisionCommitment, scoreDigest))`:
 * what the pool binds the approvals of an approve to.
 */
export const approveParamsHash = (decision: DecisionFacts): Hex =>
  keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "uint8" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [
        toUnits(decision.principal),
        decision.termWeeks,
        decision.commitment,
        decision.scoreDigest,
      ],
    ),
  );

export interface ApproveOutcome {
  /** The `approve` job, once every required signature is in. */
  jobId: string | null;
  /** The signers still missing. */
  pending: SignerKind[];
}

/**
 * Queues the pool's `approve` once the decision holds every signature it
 * needs, in the order the governance checks them (officer, then manager).
 * Until then it says who is missing (or must sign again). Call it with the
 * transaction that stored the latest signature.
 *
 * A signature with less than `MIN_DEADLINE_LEFT_S` seconds left no longer
 * counts: its signer is `pending` again, and the signatures of the others are kept.
 *
 * 409 `INVALID_STATUS` unless the decision is open and has no job yet, its
 * application is under review and its score is still the live one.
 */
export async function enqueueApproveIfComplete(
  tx: Db,
  clock: Clock,
  decisionId: string,
): Promise<ApproveOutcome> {
  // The officer's and the manager's final signatures may arrive together.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`approve:${decisionId}`}))`,
  );
  const decision = await loadDecision(tx, decisionId);
  if (decision.status !== "open" || decision.relayerJobId !== null) {
    throw new ApiError(409, "INVALID_STATUS");
  }

  // Only a live signature with time left counts; the signer of one that has
  // (almost) run out is asked again, and the others keep theirs.
  const now = new Date(clock.nowMs() + MIN_DEADLINE_LEFT_S * 1000);
  const signatures = await tx
    .select()
    .from(signedApprovals)
    .where(
      and(
        eq(signedApprovals.decisionId, decisionId),
        isNull(signedApprovals.supersededAt),
        gt(signedApprovals.deadline, now),
      ),
    )
    .orderBy(asc(signedApprovals.createdAt));
  const held = new Map(signatures.map((row) => [row.signerRole, row]));
  const required = requiredSignersOf(decision.managerRequired);
  const pending = required.filter((role) => !held.has(role));
  if (pending.length > 0) return { jobId: null, pending };

  const [application] = await tx
    .select({
      applicationRef: applications.applicationRef,
      status: applications.status,
      borrowerId: applications.borrowerId,
      pool: koperasi.poolAddress,
    })
    .from(applications)
    .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
    .where(eq(applications.id, decision.applicationId));
  if (!application?.pool) throw new Error("an approval has no pool");
  if (application.status !== "under_review") {
    throw new ApiError(409, "INVALID_STATUS");
  }
  // The consents the score rested on must still be given when the approval goes out.
  await requireAllConsents(tx, application.borrowerId);
  // A newer score replaces the decision (it is superseded), but check anyway.
  const [live] = await tx
    .select({ id: signedScores.id })
    .from(signedScores)
    .where(
      and(
        eq(signedScores.applicationId, decision.applicationId),
        isNull(signedScores.supersededAt),
      ),
    )
    .orderBy(desc(signedScores.createdAt), desc(signedScores.id))
    .limit(1);
  if (live?.id !== decision.scoreId) throw new ApiError(409, "INVALID_STATUS");

  const approvals = required.map((role) => {
    const row = held.get(role);
    if (!row) throw new Error("a required signature is missing");
    return {
      signer: getAddress(row.signerAddress),
      nonce: BigInt(row.nonce),
      deadline: BigInt(Math.floor(row.deadline.getTime() / 1000)),
      signature: row.signature as Hex,
    };
  });
  const job = await enqueue(tx, {
    kind: "approve",
    idempotencyKey: `approve:${decision.id}`,
    sender: "relayer",
    address: getAddress(application.pool),
    abi: "koperasiPool",
    functionName: "approve",
    args: [
      loanIdOf(application.applicationRef),
      {
        principal: toUnits(decision.principal),
        termWeeks: decision.termWeeks,
        decisionCommitment: decision.commitment,
      },
      decision.score,
      decision.scoreSignature,
      decision.attestationIds,
      approvals,
    ],
    applicationId: decision.applicationId,
  });
  // Guarded: a decision replaced since it was read must not get a job; the
  // error rolls the job insert back with the rest.
  const [carried] = await tx
    .update(decisions)
    .set({ relayerJobId: job.id })
    .where(
      and(
        eq(decisions.id, decision.id),
        eq(decisions.status, "open"),
        isNull(decisions.relayerJobId),
      ),
    )
    .returning({ id: decisions.id });
  if (!carried) throw new ApiError(409, "INVALID_STATUS");
  await tx
    .update(signedApprovals)
    .set({ consumedByJobId: job.id })
    .where(
      and(
        eq(signedApprovals.decisionId, decision.id),
        isNull(signedApprovals.supersededAt),
      ),
    );
  await audit(tx, {
    actorUserId: null,
    action: "decision.submitted",
    objectType: "application",
    objectId: decision.applicationId,
    meta: {
      applicationId: decision.applicationId,
      decisionId: decision.id,
      jobId: job.id,
    },
  });
  return { jobId: job.id, pending: [] };
}

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runs when the pool's `approve` is confirmed. The pool's own `LoanApproved`
 * event must name this application's loan id with the decision's principal
 * and term; then the application is approved, the decision is submitted and
 * the job is audited. The chain has the last word: a decision replaced while
 * its job was in flight is still the one that was approved.
 */
export const approveConfirmed: JobHandler = async (tx, job, receipt) => {
  if (!job.applicationId) throw new Error("approve job has no application");
  const [decision] = await tx
    .select()
    .from(decisions)
    .where(eq(decisions.relayerJobId, job.id));
  if (!decision) throw new Error("approve job has no decision");
  const [application] = await tx
    .select({
      applicationRef: applications.applicationRef,
      status: applications.status,
    })
    .from(applications)
    .where(eq(applications.id, job.applicationId));
  if (!application) throw new Error("approve job names an unknown application");
  const loanId = loanIdOf(application.applicationRef);
  const pool: Address = getAddress(job.toAddress);
  // Another contract can log any event: only the pool's own counts.
  const event = receipt.logs.find(
    (log) =>
      log.address === pool &&
      log.eventName === "LoanApproved" &&
      isRecord(log.args) &&
      lower(log.args.loanId) === loanId &&
      String(log.args.principal) === toUnits(decision.principal).toString() &&
      Number(log.args.termWeeks) === decision.termWeeks,
  );
  if (!event) throw new Error("no matching LoanApproved event");

  const [moved] = await tx
    .update(applications)
    .set({ status: "approved" })
    .where(
      and(
        eq(applications.id, job.applicationId),
        eq(applications.status, "under_review"),
      ),
    )
    .returning({ id: applications.id });
  if (!moved) {
    throw new Error(
      `approve confirmed for an application in ${application.status}`,
    );
  }
  await tx
    .update(decisions)
    .set({ status: "submitted" })
    .where(eq(decisions.id, decision.id));
  await supersedeOpenDecisions(tx, job.applicationId);
  await audit(tx, {
    actorUserId: null,
    action: "application.approved",
    objectType: "application",
    objectId: job.applicationId,
    meta: {
      applicationId: job.applicationId,
      decisionId: decision.id,
      jobId: job.id,
    },
  });
};
