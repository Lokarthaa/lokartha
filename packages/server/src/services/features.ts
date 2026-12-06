import {
  type AnomalyCode,
  addDays,
  BankStatement,
  PayrollSlips,
  QrisSettlements,
  toIcsInput,
  type VerifiedSource,
} from "@lokartha/shared";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { ApplicationRow } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { decryptJson, encryptJson, hmacHex } from "../crypto";
import type { Db } from "../db/client";
import {
  accountFingerprints,
  creditObservations,
  creditScores,
  extractedFeatures,
  icsInputs,
  kycDocuments,
  sourceData,
  sourceProofs,
  type VerifierKind,
} from "../db/schema";
import { ApiError } from "../errors";
import {
  type AttestedKind,
  attestationPeriodEnd,
  attestationVerifierKind,
  enqueueAttestation,
} from "./attestations";
import { audit } from "./audit";
import { requireAllConsents } from "./consents";
import {
  assembleBankStatement,
  assembleQris,
  type Evidence,
  INCOMPLETE,
  newest,
  newestPayroll,
  proofsUsed,
} from "./evidence";
import { jevExtractorOf } from "./jev";

export interface FeaturesDeps {
  db: Db;
  config: Pick<
    ApiConfig,
    "columnKey" | "fingerprintKey" | "nullifierKey" | "chain" | "jev"
  >;
  clock: Clock;
}

export interface FeaturesResult {
  modelVersion: string;
  outputHash: string;
  /** Codes only; the details stay with the encrypted features. */
  anomalies: AnomalyCode[];
}

/**
 * The date the extractor's window is anchored to: the day after the evidence
 * ends, so a statement that stops before the application date is judged over
 * its own last 91 days instead of a window that reaches past its end. Never
 * later than the real application date.
 */
function extractionDate(periodEnd: string, applicationDate: string): string {
  const afterEvidence = addDays(periodEnd, 1);
  return afterEvidence < applicationDate ? afterEvidence : applicationDate;
}

type EvidenceKind = "bank" | "qris" | "payroll";
const EVIDENCE_KINDS: EvidenceKind[] = ["bank", "qris", "payroll"];

/** The application's stored bank, QRIS and payroll data, each list oldest first. */
async function loadEvidence(
  tx: Db,
  config: FeaturesDeps["config"],
  applicationId: string,
): Promise<{
  bank: Evidence<BankStatement>[];
  qris: Evidence<QrisSettlements>[];
  payroll: Evidence<PayrollSlips>[];
}> {
  const rows = await tx
    .select({
      kind: sourceProofs.kind,
      claimIdentifier: sourceProofs.claimIdentifier,
      verifierKind: sourceProofs.verifierKind,
      month: sourceProofs.month,
      proofTimestamp: sourceProofs.proofTimestamp,
      payloadEnc: sourceData.payloadEnc,
    })
    .from(sourceProofs)
    .innerJoin(sourceData, eq(sourceData.sourceProofId, sourceProofs.id))
    .where(
      and(
        eq(sourceProofs.applicationId, applicationId),
        inArray(sourceProofs.kind, EVIDENCE_KINDS),
      ),
    )
    .orderBy(asc(sourceProofs.createdAt));

  const evidence = {
    bank: [] as Evidence<BankStatement>[],
    qris: [] as Evidence<QrisSettlements>[],
    payroll: [] as Evidence<PayrollSlips>[],
  };
  for (const row of rows) {
    const common = {
      claimIdentifier: row.claimIdentifier,
      verifierKind: row.verifierKind,
      month: row.month,
      timestampS: Math.floor(row.proofTimestamp.getTime() / 1000),
    };
    const payload = decryptJson<unknown>(config.columnKey, row.payloadEnc);
    switch (row.kind) {
      case "bank":
        evidence.bank.push({ ...common, data: BankStatement.parse(payload) });
        break;
      case "qris":
        evidence.qris.push({
          ...common,
          data: QrisSettlements.parse(payload),
        });
        break;
      case "payroll":
        evidence.payroll.push({ ...common, data: PayrollSlips.parse(payload) });
        break;
    }
  }
  return evidence;
}

/**
 * Run the rule-based extractor over the application's stored cash-flow
 * evidence. The features, the loan rows split out as credit observations and
 * the aggregate scoring input are written together, replacing any earlier
 * extraction. Needs both consents active (held with a shared lock until
 * commit) and a verified eKYC. Throws 409 `SCORE_LOCKED` once the application
 * has a score.
 */
export async function extractFeatures(
  deps: FeaturesDeps,
  application: Pick<
    ApplicationRow,
    "id" | "applicationRef" | "borrowerId" | "applicationDate"
  >,
  actorUserId: string,
): Promise<FeaturesResult> {
  const { db, config, clock } = deps;
  return db.transaction(async (tx) => {
    await requireAllConsents(tx, application.borrowerId);

    // The score is computed once; changing its inputs afterwards would leave
    // a score that no longer matches the features. Re-verification is a status
    // transition of its own.
    const [scored] = await tx
      .select({ id: creditScores.id })
      .from(creditScores)
      .where(eq(creditScores.applicationId, application.id));
    if (scored) throw new ApiError(409, "SCORE_LOCKED");

    const [kyc] = await tx
      .select({
        status: kycDocuments.status,
        ekycNameEnc: kycDocuments.ekycNameEnc,
      })
      .from(kycDocuments)
      .where(eq(kycDocuments.borrowerId, application.borrowerId));
    if (kyc?.status !== "verified") throw new ApiError(409, "EKYC_REQUIRED");

    const evidence = await loadEvidence(tx, config, application.id);
    const { applicationDate } = application;
    const statement = assembleBankStatement(evidence.bank, applicationDate);
    if (statement === INCOMPLETE) {
      throw new ApiError(422, "INCOMPLETE_BANK_EVIDENCE");
    }
    const qris = assembleQris(evidence.qris, applicationDate);
    if (qris === INCOMPLETE) {
      throw new ApiError(422, "INCOMPLETE_QRIS_EVIDENCE");
    }
    const payroll = newestPayroll(evidence.payroll);

    const [elsewhere] = await tx
      .select({ id: accountFingerprints.id })
      .from(accountFingerprints)
      .where(
        and(
          eq(
            accountFingerprints.fingerprintHmac,
            hmacHex(config.fingerprintKey, statement.accountFingerprint),
          ),
          ne(accountFingerprints.borrowerId, application.borrowerId),
        ),
      )
      .limit(1);

    // The model may be slow; the rules answer if it fails, so this never blocks scoring.
    const { features: extracted } = await jevExtractorOf(config).extractAsync({
      statement,
      ...(qris ? { qris } : {}),
      ...(payroll ? { payroll } : {}),
      applicant: {
        ekycName: decryptJson<string>(config.columnKey, kyc.ekycNameEnc),
        applicationDate: extractionDate(statement.periodEnd, applicationDate),
        accountReusedByOtherApplicant: elsewhere !== undefined,
      },
    });
    const { creditObservations: loans, ...features } = extracted;

    const now = sql`now()`;
    const stored = {
      modelVersion: extracted.modelVersion,
      outputHash: extracted.outputHash,
      featuresEnc: encryptJson(config.columnKey, features),
      createdAt: now,
    };
    await tx
      .insert(extractedFeatures)
      .values({ applicationId: application.id, ...stored })
      .onConflictDoUpdate({
        target: extractedFeatures.applicationId,
        set: stored,
      });
    const observations = {
      observationsEnc: encryptJson(config.columnKey, loans),
      createdAt: now,
    };
    await tx
      .insert(creditObservations)
      .values({ applicationId: application.id, ...observations })
      .onConflictDoUpdate({
        target: creditObservations.applicationId,
        set: observations,
      });
    const aggregates = { input: toIcsInput(extracted), createdAt: now };
    await tx
      .insert(icsInputs)
      .values({ applicationId: application.id, ...aggregates })
      .onConflictDoUpdate({
        target: icsInputs.applicationId,
        set: aggregates,
      });

    // Each kind of evidence the assembly used is attested on chain, once.
    const nowS = Math.floor(clock.nowMs() / 1000);
    const claimsOf = (proofs: Evidence<unknown>[]): string[] =>
      proofs.flatMap((p) =>
        p.claimIdentifier === undefined ? [] : [p.claimIdentifier],
      );
    const newestPayrollProof = newest(evidence.payroll);
    const attested: {
      kind: AttestedKind;
      source: VerifiedSource | undefined;
      claimIdentifiers: string[];
      verifierKind: VerifierKind;
    }[] = [
      {
        kind: "bank",
        source: { kind: "bank", data: statement },
        claimIdentifiers: claimsOf(proofsUsed(evidence.bank)),
        verifierKind: attestationVerifierKind(proofsUsed(evidence.bank)),
      },
      {
        kind: "qris",
        source: qris ? { kind: "qris", data: qris } : undefined,
        claimIdentifiers: claimsOf(proofsUsed(evidence.qris)),
        verifierKind: attestationVerifierKind(proofsUsed(evidence.qris)),
      },
      {
        kind: "payroll",
        source: payroll ? { kind: "payroll", data: payroll } : undefined,
        claimIdentifiers: claimsOf(
          newestPayrollProof ? [newestPayrollProof] : [],
        ),
        verifierKind: attestationVerifierKind(
          newestPayrollProof ? [newestPayrollProof] : [],
        ),
      },
    ];
    for (const { kind, source, claimIdentifiers, verifierKind } of attested) {
      const periodEnd = source ? attestationPeriodEnd(source) : null;
      if (periodEnd === null) continue;
      await enqueueAttestation(tx, config, {
        application,
        kind,
        claimIdentifiers,
        verifierKind,
        periodEnd,
        nowS,
      });
    }

    await audit(tx, {
      actorUserId,
      action: "features.extracted",
      objectType: "application",
      objectId: application.id,
      meta: {
        applicationId: application.id,
        modelVersion: extracted.modelVersion,
        outputHash: extracted.outputHash,
      },
    });
    return {
      modelVersion: extracted.modelVersion,
      outputHash: extracted.outputHash,
      anomalies: extracted.anomalies.map((a) => a.code),
    };
  });
}
