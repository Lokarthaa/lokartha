import { randomBytes } from "node:crypto";
import { toUnits } from "@lokartha/shared";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  encodePacked,
  type Hex,
  hashTypedData,
  keccak256,
  stringToBytes,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import {
  ATTESTED_KINDS,
  applications,
  attestations,
  extractedFeatures,
  relayerJobs,
  signedScores,
} from "../db/schema";
import { ApiError } from "../errors";
import { audit } from "./audit";
import { commit, commitmentFor } from "./commitments";
import { supersedeOpenDecisions } from "./decision-state";
import type { IcsService } from "./ics";

const SECONDS_PER_DAY = 86_400;
/** How long the pool may take to consume a signed score. */
export const SCORE_TTL_S = 14 * SECONDS_PER_DAY;
const NONCE_BYTES = 32;
/** The registry's `Limits.ATTESTATION_TTL`: an attestation counts for this long after it was recorded. */
export const REGISTRY_ATTESTATION_TTL_S = 30 * SECONDS_PER_DAY;
/** A score is signed, or kept, only while the pool still has this long to consume it. */
export const MIN_SCORE_LIFE_S = 3_600;

/** The EIP-712 domain name and version of the factory, as the contract defines them. */
const DOMAIN = { name: "Lokartha Pool Factory", version: "1" } as const;
const SCORE_TYPES = {
  Score: [
    { name: "applicationRef", type: "bytes32" },
    { name: "grade", type: "uint8" },
    { name: "recommendedLimit", type: "uint256" },
    { name: "recommendedWeeks", type: "uint8" },
    { name: "featureCommitment", type: "bytes32" },
    { name: "attestationsHash", type: "bytes32" },
    { name: "rulesVersion", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

/** The contract's `Grade` enum; D is never signed. */
const GRADE_CODE = { A: 0, B: 1, C: 2 } as const;

/** The `Score` struct of the factory, as the pool's `approve` takes it. */
export interface ScoreMessage {
  applicationRef: Hex;
  grade: number;
  recommendedLimit: bigint;
  recommendedWeeks: number;
  featureCommitment: Hex;
  attestationsHash: Hex;
  rulesVersion: Hex;
  nonce: bigint;
  deadline: bigint;
}

export interface SignedScore {
  /** The `signed_scores` row. */
  id: string;
  score: ScoreMessage;
  /** The ordered attestation ids whose packed hash is `score.attestationsHash`. */
  attestationIds: Hex[];
  signature: Hex;
  digest: Hex;
}

export interface SignScoreDeps {
  db: Db;
  config: Pick<ApiConfig, "columnKey" | "chain">;
  clock: Clock;
  ics: IcsService;
}

/** What the signature depends on, as the chain and the database hold it now. */
interface Evidence {
  /** The newest attestation id of each kind, in the order bank, qris, payroll. */
  attestationIds: Hex[];
  /** Epoch seconds of the earliest `record` among them. */
  earliestRecordedS: number;
}

/**
 * The attestations the score would be signed over: the newest row of each
 * kind (older rows are superseded evidence), in the fixed order bank, qris,
 * payroll. Each must be confirmed with its id and block time, and the bank
 * one must exist. Null when the application is not yet confirmed on chain
 * (its `submit` job) or an attestation is still pending.
 */
async function currentEvidence(
  tx: Db,
  applicationId: string,
): Promise<Evidence | null> {
  const [submit] = await tx
    .select({ status: relayerJobs.status })
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, `submit:${applicationId}`));
  if (submit?.status !== "confirmed") return null;

  const rows = await tx
    .select({
      kind: attestations.kind,
      attestationId: attestations.attestationId,
      recordedAt: attestations.recordedAt,
      jobStatus: relayerJobs.status,
    })
    .from(attestations)
    .leftJoin(relayerJobs, eq(relayerJobs.id, attestations.relayerJobId))
    .where(eq(attestations.applicationId, applicationId))
    .orderBy(asc(attestations.createdAt), asc(attestations.id));

  const attestationIds: Hex[] = [];
  let earliestRecordedS = Number.POSITIVE_INFINITY;
  for (const kind of ATTESTED_KINDS) {
    const newest = rows.findLast((row) => row.kind === kind);
    if (!newest) {
      if (kind === "bank") return null;
      continue;
    }
    if (
      newest.jobStatus !== "confirmed" ||
      !newest.attestationId ||
      !newest.recordedAt
    ) {
      return null;
    }
    attestationIds.push(newest.attestationId as Hex);
    earliestRecordedS = Math.min(
      earliestRecordedS,
      Math.floor(newest.recordedAt.getTime() / 1000),
    );
  }
  return { attestationIds, earliestRecordedS };
}

/** What the `feature` commitment covers: the extractor's output hash. */
const featurePreimage = (outputHash: string): { outputHash: string } => ({
  outputHash,
});

const attestationsHashOf = (ids: Hex[]): Hex =>
  keccak256(
    encodePacked(
      ids.map(() => "bytes32" as const),
      ids,
    ),
  );

export const reviveScore = (
  stored: Record<string, string | number>,
): ScoreMessage => ({
  applicationRef: stored.applicationRef as Hex,
  grade: Number(stored.grade),
  recommendedLimit: BigInt(stored.recommendedLimit as string),
  recommendedWeeks: Number(stored.recommendedWeeks),
  featureCommitment: stored.featureCommitment as Hex,
  attestationsHash: stored.attestationsHash as Hex,
  rulesVersion: stored.rulesVersion as Hex,
  nonce: BigInt(stored.nonce as string),
  deadline: BigInt(stored.deadline as string),
});

/** The latest signature kept for an application that no reverification replaced: the one that counts. */
export async function storedSignedScore(
  db: Db,
  applicationId: string,
): Promise<SignedScore | null> {
  const [row] = await db
    .select()
    .from(signedScores)
    .where(
      and(
        eq(signedScores.applicationId, applicationId),
        isNull(signedScores.supersededAt),
      ),
    )
    .orderBy(desc(signedScores.createdAt), desc(signedScores.id))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    score: reviveScore(row.score as Record<string, string | number>),
    attestationIds: row.attestationIds as Hex[],
    signature: row.signature as Hex,
    digest: row.digest as Hex,
  };
}

/**
 * The stored signature when it can still be used: the pool has more than an
 * hour left to consume it, and it covers the feature commitment (of the
 * features as they stand now) and the attestations as they stand now.
 */
async function currentSignedScore(
  tx: Db,
  applicationId: string,
  nowS: number,
  evidence: Evidence,
): Promise<SignedScore | null> {
  const signed = await storedSignedScore(tx, applicationId);
  if (!signed) return null;
  if (Number(signed.score.deadline) <= nowS + MIN_SCORE_LIFE_S) return null;
  if (
    signed.score.attestationsHash !==
    attestationsHashOf(evidence.attestationIds)
  ) {
    return null;
  }
  // The feature commitment is derived from the features as they stand now:
  // re-extracted features make a new version, and the old signature is stale.
  const [features] = await tx
    .select({ outputHash: extractedFeatures.outputHash })
    .from(extractedFeatures)
    .where(eq(extractedFeatures.applicationId, applicationId));
  if (!features) return null;
  const feature = await commitmentFor(
    tx,
    applicationId,
    "feature",
    featurePreimage(features.outputHash),
  );
  return feature === signed.score.featureCommitment ? signed : null;
}

/**
 * The signed score that can be used now, or null: see `currentSignedScore`.
 * It needs the application on chain and every attestation confirmed.
 */
export async function currentSignedScoreOf(
  db: Db,
  clock: Clock,
  applicationId: string,
): Promise<SignedScore | null> {
  const evidence = await currentEvidence(db, applicationId);
  if (!evidence) return null;
  const nowS = Math.floor(clock.nowMs() / 1000);
  return currentSignedScore(db, applicationId, nowS, evidence);
}

/** Whether a signed score is current: what `GET /scores` reports as `signed`. */
export async function hasCurrentSignedScore(
  db: Db,
  clock: Clock,
  applicationId: string,
): Promise<boolean> {
  return (await currentSignedScoreOf(db, clock, applicationId)) !== null;
}

/**
 * Signs the ICS score of an application with the SCORER key, under the
 * factory's EIP-712 domain, for the pool's `approve` to verify on chain.
 *
 * A signature is reused while it is current. One that is near its deadline
 * (an hour or less), or no longer matches the feature commitment or the
 * attestations, is replaced by a new signature with a new nonce; the old row
 * stays. The deadline is 14 days out, cut short so it never outlives the
 * earliest attestation's registry validity less an hour.
 *
 * `"GRADE_D"`: a rejection, never signed. `"NOT_SIGNABLE"`: grade A to C
 * with a zero limit or tenor. `"PENDING"`: the application is not yet on
 * chain, an attestation is not yet confirmed, or the attestations leave
 * too little time to sign. Throws 409 `SCORE_REQUIRED` when no score was
 * computed and 409 `FEATURES_CHANGED` when it is stale.
 */
export async function signScore(
  deps: SignScoreDeps,
  applicationId: string,
): Promise<SignedScore | "PENDING" | "GRADE_D" | "NOT_SIGNABLE"> {
  const { db, config, clock } = deps;
  const stored = await deps.ics.get(applicationId);
  if (stored === null) throw new ApiError(409, "SCORE_REQUIRED");
  if (stored.stale) throw new ApiError(409, "FEATURES_CHANGED");
  const { result } = stored;
  if (result.grade === "D") return "GRADE_D";
  if (result.limit <= 0 || result.termWeeks <= 0) return "NOT_SIGNABLE";
  const grade = GRADE_CODE[result.grade];

  return db.transaction(async (tx) => {
    // One signature at a time per application.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${applicationId}))`,
    );
    const evidence = await currentEvidence(tx, applicationId);
    if (!evidence) return "PENDING";
    const nowS = Math.floor(clock.nowMs() / 1000);
    const current = await currentSignedScore(tx, applicationId, nowS, evidence);
    if (current) return current;

    const deadlineS = Math.min(
      nowS + SCORE_TTL_S,
      evidence.earliestRecordedS +
        REGISTRY_ATTESTATION_TTL_S -
        MIN_SCORE_LIFE_S,
    );
    if (deadlineS <= nowS + MIN_SCORE_LIFE_S) return "PENDING";

    const [application] = await tx
      .select({ applicationRef: applications.applicationRef })
      .from(applications)
      .where(eq(applications.id, applicationId));
    const [features] = await tx
      .select({ outputHash: extractedFeatures.outputHash })
      .from(extractedFeatures)
      .where(eq(extractedFeatures.applicationId, applicationId));
    if (!application || !features) {
      throw new Error("a scored application has no features");
    }

    const featureCommitment = await commit(
      tx,
      config,
      applicationId,
      "feature",
      featurePreimage(features.outputHash),
    );
    const score: ScoreMessage = {
      applicationRef: loanIdOf(application.applicationRef),
      grade,
      recommendedLimit: toUnits(result.limit),
      recommendedWeeks: result.termWeeks,
      featureCommitment,
      attestationsHash: attestationsHashOf(evidence.attestationIds),
      rulesVersion: keccak256(stringToBytes(result.rulesVersion)),
      nonce: BigInt(toHex(randomBytes(NONCE_BYTES))),
      deadline: BigInt(deadlineS),
    };
    const typed = {
      domain: {
        ...DOMAIN,
        chainId: config.chain.chainId,
        verifyingContract: config.chain.deployments.factory,
      },
      types: SCORE_TYPES,
      primaryType: "Score",
      message: score,
    } as const;
    const signature = await privateKeyToAccount(
      config.chain.keys.scorer,
    ).signTypedData(typed);
    const digest = hashTypedData(typed);

    const [inserted] = await tx
      .insert(signedScores)
      .values({
        applicationId,
        score: Object.fromEntries(
          Object.entries(score).map(([key, value]) => [key, String(value)]),
        ),
        attestationIds: evidence.attestationIds,
        signature,
        digest,
        nonce: score.nonce.toString(),
        deadline: new Date(deadlineS * 1000),
      })
      .returning({ id: signedScores.id });
    if (!inserted) throw new Error("signed score insert returned no row");
    // A decision was made for the score that this one replaces: the officer decides again.
    await supersedeOpenDecisions(tx, applicationId);
    await audit(tx, {
      actorUserId: null,
      action: "score.signed",
      objectType: "credit_score",
      objectId: applicationId,
      meta: { applicationId, digest },
    });
    return {
      id: inserted.id,
      score,
      attestationIds: evidence.attestationIds,
      signature,
      digest,
    };
  });
}
