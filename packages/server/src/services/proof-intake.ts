import {
  addDays,
  DevProofVerifier,
  type IdebReport,
  type ProofVerifier,
  ReclaimProofVerifier,
  type SourceKind,
  type VerifiedSource,
  ZkFetchProofVerifier,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import type { Address } from "viem";
import type { ApplicationRow, BorrowerRow } from "../auth/guards";
import type { Clock } from "../clock";
import { type ApiConfig, RECLAIM_SOURCE_PATHS } from "../config";
import { encryptJson, hmacHex } from "../crypto";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  accountFingerprints,
  idebReports,
  sourceData,
  sourceProofs,
  VERIFIER_KIND_DEV,
  VERIFIER_KIND_RECLAIM,
  type VerifierKind,
} from "../db/schema";
import { ApiError } from "../errors";
import { audit } from "./audit";
import { requireActiveConsent } from "./consents";
import { MONTHLY_PROOF_MONTHS, priorMonths } from "./months";

export { priorMonths };

const SECONDS_PER_DAY = 86_400;
const DEFAULT_MAX_AGE_S = SECONDS_PER_DAY;
/** Bank and QRIS data must reach back to this many days before the application. */
const CASHFLOW_FRESH_DAYS = 30;
/** How many months before the application month a payroll slip may be the last. */
const PAYROLL_FRESH_MONTHS = 2;
const IDEB_FRESH_S = 30 * SECONDS_PER_DAY;
/** The unique constraints that make a proof single-use. */
const PROOF_UNIQUE_CONSTRAINTS = [
  "source_proofs_claim_identifier_unique",
  "source_proofs_nullifier_unique",
] as const;

export interface IntakeDeps {
  db: Db;
  config: Pick<
    ApiConfig,
    "devWitnesses" | "reclaim" | "nullifierKey" | "fingerprintKey" | "columnKey"
  >;
  clock: Clock;
  /** A verifier that already checked where the proof came from (Reclaim Builder); else chosen by proof. */
  verifier?: ProofVerifier;
  /** Verifier proof age limit in seconds; one day unless set. */
  maxAgeS?: number;
}

export interface IntakeBody {
  proof: unknown;
  month?: string;
}

export interface IntakeResult {
  id: string;
  kind: SourceKind;
  month: string | null;
}

type IntakeApplication = Pick<
  ApplicationRow,
  "id" | "applicationRef" | "applicationDate"
>;
/** The owner of the application: the actor of every audit row below. */
type IntakeBorrower = Pick<BorrowerRow, "id" | "applicantRef" | "userId">;

/** The largest of `values` (ISO dates and months sort as text), or null when empty. */
function latest(values: string[]): string | null {
  return values.reduce<string | null>(
    (best, value) => (best === null || value > best ? value : best),
    null,
  );
}

/**
 * Whether the data is recent enough for an application made on
 * `applicationDate`. A monthly bank or QRIS proof is bounded by the four month
 * window instead; the recency of the merged set is judged when evidence is
 * assembled for scoring.
 */
function isFresh(
  source: VerifiedSource,
  month: string | null,
  applicationDate: string,
  ageS: number,
): boolean {
  if (month !== null) return true;
  const earliest = addDays(applicationDate, -CASHFLOW_FRESH_DAYS);
  switch (source.kind) {
    case "bank":
      return source.data.periodEnd >= earliest;
    case "qris": {
      const last = latest(source.data.settlements.map((s) => s.date));
      return last !== null && last >= earliest;
    }
    case "payroll": {
      const last = latest(source.data.slips.map((s) => s.month));
      return (
        last !== null &&
        priorMonths(applicationDate, PAYROLL_FRESH_MONTHS).includes(last)
      );
    }
    case "ideb":
      return ageS <= IDEB_FRESH_S;
  }
}

/** The `claimData.provider` of every real Reclaim http proof; dev proofs name a `lokartha-dev/...` provider. */
const RECLAIM_HTTP_PROVIDER = "http";

interface SelectedVerifier {
  verifier: ProofVerifier;
  verifierKind: VerifierKind;
  trusted: Record<SourceKind, Address[]>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isReclaimProof(proof: unknown): boolean {
  return (
    isRecord(proof) &&
    isRecord(proof.claimData) &&
    proof.claimData.provider === RECLAIM_HTTP_PROVIDER
  );
}

/**
 * Whether the signed context names one of our configured providers. A proof of
 * a pasted link may carry a provider hash too (the attestor adds its own), but
 * never one of ours.
 */
function namesProvider(
  proof: unknown,
  known: Partial<Record<string, { providerHashes: readonly string[] }>>,
): boolean {
  if (!isRecord(proof) || !isRecord(proof.claimData)) return false;
  const { context } = proof.claimData;
  if (typeof context !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(context);
    if (!isRecord(parsed) || typeof parsed.providerHash !== "string") {
      return false;
    }
    const hash = parsed.providerHash.toLowerCase();
    return Object.values(known).some((provider) =>
      provider?.providerHashes.some((item) => item.toLowerCase() === hash),
    );
  } catch {
    return false;
  }
}

/**
 * Provider-based proofs go to the provider verifier. A proof of a link the
 * server fetched has no provider hash, so its signed request is compared with
 * the one the server asks for instead.
 */
export function reclaimVerifier(
  reclaim: NonNullable<IntakeDeps["config"]["reclaim"]>,
  proof: unknown,
): ProofVerifier {
  if (namesProvider(proof, reclaim.providers)) {
    return new ReclaimProofVerifier({ providers: reclaim.providers });
  }
  return new ZkFetchProofVerifier({
    sources: {
      bank: { url: `${reclaim.origin}${RECLAIM_SOURCE_PATHS.bank}` },
      qris: { url: `${reclaim.origin}${RECLAIM_SOURCE_PATHS.qris}` },
      payroll: { url: `${reclaim.origin}${RECLAIM_SOURCE_PATHS.payroll}` },
      ideb: { url: `${reclaim.origin}${RECLAIM_SOURCE_PATHS.ideb}` },
    },
  });
}

/**
 * The verifier for a proof and the witnesses it may be signed by: Reclaim http
 * proofs go to the Reclaim verifier and its attestors (bank and QRIS only),
 * everything else to the dev verifier and the dev witnesses. A Reclaim proof
 * is refused when Reclaim is not configured.
 */
function selectVerifier(
  config: IntakeDeps["config"],
  proof: unknown,
  given: ProofVerifier | undefined,
): SelectedVerifier {
  const dev = config.devWitnesses;
  const devTrusted = {
    bank: dev.bank ? [dev.bank] : [],
    qris: dev.qris ? [dev.qris] : [],
    payroll: dev.payroll ? [dev.payroll] : [],
    ideb: dev.ideb ? [dev.ideb] : [],
  };
  if (given) {
    return {
      verifier: given,
      verifierKind: VERIFIER_KIND_RECLAIM,
      trusted: devTrusted,
    };
  }
  if (!isReclaimProof(proof)) {
    return {
      verifier: new DevProofVerifier(),
      verifierKind: VERIFIER_KIND_DEV,
      trusted: devTrusted,
    };
  }
  const { reclaim } = config;
  if (reclaim === null) throw new ApiError(422, "UNKNOWN_PROVIDER");
  return {
    verifier: reclaimVerifier(reclaim, proof),
    verifierKind: VERIFIER_KIND_RECLAIM,
    trusted: {
      bank: reclaim.attestors,
      qris: reclaim.attestors,
      payroll: [],
      ideb: [],
    },
  };
}

/**
 * Verify, check and store one proof (dev or Reclaim) for the owner of `application`.
 * Everything is written in one transaction: a rejected proof leaves nothing.
 */
export async function intakeProof(
  deps: IntakeDeps,
  application: IntakeApplication,
  borrower: IntakeBorrower,
  body: IntakeBody,
): Promise<IntakeResult> {
  const { db, config, clock } = deps;
  const { applicationDate } = application;
  if (
    body.month !== undefined &&
    !priorMonths(applicationDate, MONTHLY_PROOF_MONTHS).includes(body.month)
  ) {
    throw new ApiError(422, "WRONG_APPLICATION");
  }

  const nowS = Math.floor(clock.nowMs() / 1000);
  const { verifier, verifierKind, trusted } = selectVerifier(
    config,
    body.proof,
    deps.verifier,
  );
  const result = await verifier.verify(body.proof, {
    applicationRef: application.applicationRef,
    applicantRef: borrower.applicantRef,
    nowS,
    maxAgeS: deps.maxAgeS ?? DEFAULT_MAX_AGE_S,
    trustedWitnesses: trusted,
    month: body.month,
  });
  if (!result.ok) throw new ApiError(422, result.reason);
  const { source } = result;

  try {
    return await db.transaction(async (tx) => {
      await requireActiveConsent(
        tx,
        borrower.id,
        source.kind === "ideb" ? "credit_history_review" : "cashflow_scoring",
      );
      const [existing] = await tx
        .select({ id: sourceProofs.id })
        .from(sourceProofs)
        .where(eq(sourceProofs.claimIdentifier, result.claimIdentifier))
        .limit(1);
      if (existing) throw new ApiError(409, "PROOF_REUSED");
      if (
        !isFresh(
          source,
          result.month,
          applicationDate,
          nowS - result.timestampS,
        )
      ) {
        throw new ApiError(422, "STALE_DATA");
      }

      const [proof] = await tx
        .insert(sourceProofs)
        .values({
          applicationId: application.id,
          kind: source.kind,
          month: result.month,
          claimIdentifier: result.claimIdentifier,
          nullifier: hmacHex(config.nullifierKey, result.claimIdentifier),
          witness: result.witness,
          verifierKind,
          proofTimestamp: new Date(result.timestampS * 1000),
        })
        .returning({ id: sourceProofs.id });
      if (!proof) throw new Error("source proof insert returned no row");

      if (source.kind === "ideb") {
        // The bureau report never goes to source_data, which the scorer reads.
        await tx.insert(idebReports).values({
          applicationId: application.id,
          sourceProofId: proof.id,
          verified: true,
          reportEnc: encryptJson(config.columnKey, source.data),
        });
      } else {
        await tx.insert(sourceData).values({
          sourceProofId: proof.id,
          payloadEnc: encryptJson(config.columnKey, source.data),
        });
      }
      if (result.accountFingerprint !== null) {
        // Reuse across borrowers is flagged when scoring; it is not rejected here.
        await tx
          .insert(accountFingerprints)
          .values({
            fingerprintHmac: hmacHex(
              config.fingerprintKey,
              result.accountFingerprint,
            ),
            borrowerId: borrower.id,
          })
          .onConflictDoNothing({
            target: [
              accountFingerprints.fingerprintHmac,
              accountFingerprints.borrowerId,
            ],
          });
      }
      await audit(tx, {
        actorUserId: borrower.userId,
        action: "proof.accepted",
        objectType: "source_proof",
        objectId: proof.id,
        meta: {
          applicationId: application.id,
          kind: source.kind,
          month: result.month,
          claimIdentifier: result.claimIdentifier,
        },
      });
      return { id: proof.id, kind: source.kind, month: result.month };
    });
  } catch (error) {
    // A racing request with the same proof loses at the unique constraints;
    // any other unique violation is a different bug and rethrows.
    if (isUniqueViolation(error, PROOF_UNIQUE_CONSTRAINTS))
      throw new ApiError(409, "PROOF_REUSED");
    throw error;
  }
}

/**
 * Store an iDeb report the borrower uploaded as a file. There is no witness
 * behind it, so it is kept as unverified and has no source proof.
 */
export async function storeIdebUpload(
  deps: Pick<IntakeDeps, "db" | "config">,
  application: Pick<ApplicationRow, "id">,
  borrower: Pick<BorrowerRow, "id" | "userId">,
  report: IdebReport,
): Promise<{ id: string; verified: false }> {
  const { db, config } = deps;
  return db.transaction(async (tx) => {
    await requireActiveConsent(tx, borrower.id, "credit_history_review");
    const [row] = await tx
      .insert(idebReports)
      .values({
        applicationId: application.id,
        sourceProofId: null,
        verified: false,
        reportEnc: encryptJson(config.columnKey, report),
      })
      .returning({ id: idebReports.id });
    if (!row) throw new Error("ideb report insert returned no row");
    await audit(tx, {
      actorUserId: borrower.userId,
      action: "ideb.uploaded",
      objectType: "ideb_report",
      objectId: row.id,
      meta: { applicationId: application.id },
    });
    return { id: row.id, verified: false };
  });
}
