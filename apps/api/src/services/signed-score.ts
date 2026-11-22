import { randomBytes } from "node:crypto";
import { toUnits } from "@lokartha/shared";
import { asc, eq } from "drizzle-orm";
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
import { commit } from "./commitments";
import type { IcsService } from "./ics";

const SECONDS_PER_DAY = 86_400;
/** How long the pool may take to consume a signed score. */
export const SCORE_TTL_S = 14 * SECONDS_PER_DAY;
const NONCE_BYTES = 32;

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
  score: ScoreMessage;
  signature: Hex;
  digest: Hex;
}

export interface SignScoreDeps {
  db: Db;
  config: Pick<ApiConfig, "columnKey" | "chain">;
  clock: Clock;
  ics: IcsService;
}

/** What the pool still waits for before the score can be signed. */
type Readiness = { ready: true; attestationIds: Hex[] } | { ready: false };

/**
 * Whether the application is on chain and every attestation recorded for it
 * is confirmed, and the ids of those attestations for `attestationsHash`:
 * the newest row of each kind, in the fixed order bank, qris, payroll. The
 * bank attestation is required; a kind with no row is skipped.
 */
async function readiness(tx: Db, applicationId: string): Promise<Readiness> {
  const [submit] = await tx
    .select({ status: relayerJobs.status })
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, `submit:${applicationId}`));
  if (submit?.status !== "confirmed") return { ready: false };

  const rows = await tx
    .select({
      kind: attestations.kind,
      attestationId: attestations.attestationId,
      jobStatus: relayerJobs.status,
    })
    .from(attestations)
    .leftJoin(relayerJobs, eq(relayerJobs.id, attestations.relayerJobId))
    .where(eq(attestations.applicationId, applicationId))
    .orderBy(asc(attestations.createdAt));
  if (rows.some((r) => r.jobStatus !== "confirmed" || !r.attestationId)) {
    return { ready: false };
  }

  const attestationIds: Hex[] = [];
  for (const kind of ATTESTED_KINDS) {
    const newest = rows.findLast((r) => r.kind === kind);
    if (newest?.attestationId) attestationIds.push(newest.attestationId as Hex);
  }
  const hasBank = rows.some((r) => r.kind === "bank");
  return hasBank ? { ready: true, attestationIds } : { ready: false };
}

const reviveScore = (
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

/** The signed score kept for an application, if there is one. */
export async function storedSignedScore(
  db: Db,
  applicationId: string,
): Promise<SignedScore | null> {
  const [row] = await db
    .select()
    .from(signedScores)
    .where(eq(signedScores.applicationId, applicationId));
  if (!row) return null;
  return {
    score: reviveScore(row.score as Record<string, string | number>),
    signature: row.signature as Hex,
    digest: row.digest as Hex,
  };
}

/**
 * Signs the ICS score of an application with the SCORER key, under the
 * factory's EIP-712 domain, for the pool's `approve` to verify on chain.
 *
 * Signed once: a second call returns the stored signature. `"GRADE_D"` means
 * the score is a rejection, which is never signed. `"PENDING"` means the
 * application is not yet on chain or one of its attestations is not yet
 * confirmed; ask again after the relayer has drained. Throws 409
 * `SCORE_REQUIRED` when no score was computed.
 */
export async function signScore(
  deps: SignScoreDeps,
  applicationId: string,
): Promise<SignedScore | "PENDING" | "GRADE_D"> {
  const { db, config, clock } = deps;
  const existing = await storedSignedScore(db, applicationId);
  if (existing) return existing;

  const stored = await deps.ics.get(applicationId);
  if (stored === null) throw new ApiError(409, "SCORE_REQUIRED");
  const { result } = stored;
  if (result.grade === "D") return "GRADE_D";
  const grade = GRADE_CODE[result.grade];

  return db.transaction(async (tx) => {
    const ready = await readiness(tx, applicationId);
    if (!ready.ready) return "PENDING";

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
      { outputHash: features.outputHash },
    );
    const nowS = Math.floor(clock.nowMs() / 1000);
    const score: ScoreMessage = {
      applicationRef: loanIdOf(application.applicationRef),
      grade,
      recommendedLimit: toUnits(result.limit),
      recommendedWeeks: result.termWeeks,
      featureCommitment,
      attestationsHash: keccak256(
        encodePacked(
          ready.attestationIds.map(() => "bytes32" as const),
          ready.attestationIds,
        ),
      ),
      rulesVersion: keccak256(stringToBytes(result.rulesVersion)),
      nonce: BigInt(toHex(randomBytes(NONCE_BYTES))),
      deadline: BigInt(nowS + SCORE_TTL_S),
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

    const [created] = await tx
      .insert(signedScores)
      .values({
        applicationId,
        score: Object.fromEntries(
          Object.entries(score).map(([key, value]) => [key, String(value)]),
        ),
        signature,
        digest,
        nonce: score.nonce.toString(),
        deadline: new Date(Number(score.deadline) * 1000),
      })
      .onConflictDoNothing()
      .returning({ id: signedScores.id });
    if (!created) {
      // A concurrent call signed first: answer with its signature.
      const winner = await storedSignedScore(tx, applicationId);
      if (!winner) throw new Error("signed score vanished after a conflict");
      return winner;
    }
    await audit(tx, {
      actorUserId: null,
      action: "score.signed",
      objectType: "credit_score",
      objectId: applicationId,
      meta: { applicationId, digest },
    });
    return { score, signature, digest };
  });
}
