import {
  type AnomalyCode,
  addDays,
  BankStatement,
  PayrollSlips,
  QrisSettlements,
  RuleBasedExtractor,
  toIcsInput,
  type VerifiedSource,
} from "@lokartha/shared";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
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
} from "../db/schema";
import { ApiError } from "../errors";
import {
  type AttestedKind,
  attestationFresh,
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
  newestPayroll,
} from "./evidence";

export interface FeaturesDeps {
  db: Db;
  config: Pick<
    ApiConfig,
    "columnKey" | "fingerprintKey" | "nullifierKey" | "chain"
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
    // a score that no longer matches the features. A reverification request
    // supersedes the score, and that is what opens the features again.
    const [scored] = await tx
      .select({ id: creditScores.id })
      .from(creditScores)
      .where(
        and(
          eq(creditScores.applicationId, application.id),
          isNull(creditScores.supersededAt),
        ),
      );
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
    const assembledBank = assembleBankStatement(evidence.bank, applicationDate);
    if (assembledBank === INCOMPLETE) {
      throw new ApiError(422, "INCOMPLETE_BANK_EVIDENCE");
    }
    const assembledQris = assembleQris(evidence.qris, applicationDate);
    if (assembledQris === INCOMPLETE) {
      throw new ApiError(422, "INCOMPLETE_QRIS_EVIDENCE");
    }
    const assembledPayroll = newestPayroll(evidence.payroll);
    const statement = assembledBank.data;
    const qris = assembledQris?.data;
    const payroll = assembledPayroll?.data;

    // Each kind of evidence the assembly used is attested on chain, once. The
    // registry only takes a recent period, so stale evidence is refused here,
    // before anything is written.
    const nowS = Math.floor(clock.nowMs() / 1000);
    const attested: {
      kind: AttestedKind;
      source: VerifiedSource;
      used: Evidence<unknown>[];
    }[] = [
      {
        kind: "bank",
        source: { kind: "bank", data: statement },
        used: assembledBank.used,
      },
      ...(assembledQris
        ? [
            {
              kind: "qris" as const,
              source: { kind: "qris" as const, data: assembledQris.data },
              used: assembledQris.used,
            },
          ]
        : []),
      ...(assembledPayroll
        ? [
            {
              kind: "payroll" as const,
              source: { kind: "payroll" as const, data: assembledPayroll.data },
              used: assembledPayroll.used,
            },
          ]
        : []),
    ];
    const periods = attested.map((item) => ({
      ...item,
      periodEnd: attestationPeriodEnd(item.source),
    }));
    for (const { periodEnd } of periods) {
      if (periodEnd === null || !attestationFresh(periodEnd, nowS)) {
        throw new ApiError(422, "STALE_DATA");
      }
    }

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

    const extracted = new RuleBasedExtractor().extract({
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

    for (const { kind, used, periodEnd } of periods) {
      await enqueueAttestation(tx, config, {
        application,
        kind,
        claimIdentifiers: used.map((p) => p.claimIdentifier),
        verifierKind: attestationVerifierKind(used),
        periodEnd: periodEnd as number,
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
