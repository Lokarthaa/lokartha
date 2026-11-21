import {
  addDays,
  type IdebReport,
  type ProofVerifier,
  type SourceKind,
  type VerifiedSource,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import type { ApplicationRow, BorrowerRow } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { encryptJson, hmacHex } from "../crypto";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  accountFingerprints,
  idebReports,
  sourceData,
  sourceProofs,
} from "../db/schema";
import { ApiError } from "../errors";
import { audit } from "./audit";
import { requireActiveConsent } from "./consents";

const SECONDS_PER_DAY = 86_400;
const DEFAULT_MAX_AGE_S = SECONDS_PER_DAY;
/** How many calendar months before the application a monthly proof may cover. */
const MONTHLY_PROOF_MONTHS = 3;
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
    "devWitnesses" | "nullifierKey" | "fingerprintKey" | "columnKey"
  >;
  clock: Clock;
  verifier: ProofVerifier;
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

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The `count` calendar months before the month of `date`, as `YYYY-MM`, nearest first. */
export function priorMonths(date: string, count: number): string[] {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const months: string[] = [];
  for (let back = 1; back <= count; back++) {
    const index = year * 12 + (month - 1) - back;
    months.push(`${Math.floor(index / 12)}-${pad2((index % 12) + 1)}`);
  }
  return months;
}

/** The largest of `values` (ISO dates and months sort as text), or null when empty. */
function latest(values: string[]): string | null {
  return values.reduce<string | null>(
    (best, value) => (best === null || value > best ? value : best),
    null,
  );
}

/**
 * Whether the data is recent enough for an application made on
 * `applicationDate`. A monthly bank or QRIS proof is bounded by the three month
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

/**
 * Verify, check and store one dev proof for the owner of `application`.
 * Everything is written in one transaction: a rejected proof leaves nothing.
 */
export async function intakeProof(
  deps: IntakeDeps,
  application: IntakeApplication,
  borrower: IntakeBorrower,
  body: IntakeBody,
): Promise<IntakeResult> {
  const { db, config, clock, verifier } = deps;
  const { applicationDate } = application;
  if (
    body.month !== undefined &&
    !priorMonths(applicationDate, MONTHLY_PROOF_MONTHS).includes(body.month)
  ) {
    throw new ApiError(422, "WRONG_APPLICATION");
  }

  const nowS = Math.floor(clock.nowMs() / 1000);
  const trusted = config.devWitnesses;
  const result = await verifier.verify(body.proof, {
    applicationRef: application.applicationRef,
    applicantRef: borrower.applicantRef,
    nowS,
    maxAgeS: deps.maxAgeS ?? DEFAULT_MAX_AGE_S,
    trustedWitnesses: {
      bank: [trusted.bank],
      qris: [trusted.qris],
      payroll: [trusted.payroll],
      ideb: [trusted.ideb],
    },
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
