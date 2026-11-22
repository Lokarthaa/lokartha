import { addDays, type VerifiedSource } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loanIdOf, newSalt, saltedCommitment } from "../chain/ids";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import { applications, attestations } from "../db/schema";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";

const SECONDS_PER_DAY = 86_400;
/** How long the signed attestation may wait to be sent. */
export const ATTESTATION_TTL_S = 3_600;
/** `verifierKind` 0: the dev witness. */
const VERIFIER_KIND_DEV = 0;
/**
 * The registry refuses a period that ended more than this long ago
 * (`Limits.MAX_PERIOD_AGE`, 7 days). One hour is kept back so a job that waits
 * in the queue still lands inside the window.
 */
const MAX_PERIOD_AGE_S = 7 * SECONDS_PER_DAY;
const QUEUE_MARGIN_S = 3_600;

/** The EIP-712 domain name and version of the registry, as the contract defines them. */
const DOMAIN = { name: "Lokartha Attestation Registry", version: "1" } as const;
const ATTESTATION_TYPES = {
  Attestation: [
    { name: "applicationRef", type: "bytes32" },
    { name: "commitment", type: "bytes32" },
    { name: "periodEnd", type: "uint64" },
    { name: "nullifier", type: "bytes32" },
    { name: "verifierKind", type: "uint8" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

type AttestationConfig = Pick<ApiConfig, "columnKey" | "chain">;

const midnightAfter = (isoDate: string): number =>
  Date.parse(`${addDays(isoDate, 1)}T00:00:00Z`) / 1000;

/**
 * Epoch seconds at 00:00 UTC of the day after the evidence period of a
 * verified source: the end of a bank statement, the last QRIS settlement, or
 * the last day of the last payroll month. Null for iDeb (never attested) and
 * for a source with no dated entry.
 */
export function attestationPeriodEnd(source: VerifiedSource): number | null {
  switch (source.kind) {
    case "bank":
      return midnightAfter(source.data.periodEnd);
    case "qris": {
      const last = source.data.settlements
        .map((s) => s.date)
        .sort()
        .at(-1);
      return last === undefined ? null : midnightAfter(last);
    }
    case "payroll": {
      const last = source.data.slips
        .map((s) => s.month)
        .sort()
        .at(-1);
      if (last === undefined) return null;
      const year = Number(last.slice(0, 4));
      const month = Number(last.slice(5, 7));
      // `month` counts from 1, so as a 0-based index it is the next month.
      return Date.UTC(year, month, 1) / 1000;
    }
    case "ideb":
      return null;
  }
}

/** Whether the registry would take a period ending at `periodEnd` at time `nowS`. */
export function periodEndAccepted(periodEnd: number, nowS: number): boolean {
  return (
    periodEnd <= nowS && nowS - periodEnd <= MAX_PERIOD_AGE_S - QUEUE_MARGIN_S
  );
}

export interface NewAttestation {
  application: { id: string; applicationRef: string };
  sourceProofId: string;
  claimIdentifier: string;
  /** The HMAC nullifier of the proof, as lowercase hex without `0x`. */
  nullifier: string;
  periodEnd: number;
  nowS: number;
}

/**
 * Signs the attestation of an accepted proof with the ATTESTOR key and queues
 * `AttestationRegistry.record`, in the transaction that accepts the proof.
 *
 * Only a salted commitment of the claim identifier, the HMAC nullifier and the
 * period end go on chain: nothing there derives from a name, an account or a
 * reference of the applicant.
 *
 * A period the registry would refuse (still running, or older than its
 * window) is not queued: the job would only revert, and the audit row says so.
 */
export async function enqueueAttestation(
  tx: Db,
  config: AttestationConfig,
  input: NewAttestation,
): Promise<void> {
  const { application, sourceProofId, nowS, periodEnd } = input;
  if (!periodEndAccepted(periodEnd, nowS)) {
    await audit(tx, {
      actorUserId: null,
      action: "attestation.skipped",
      objectType: "source_proof",
      objectId: sourceProofId,
      meta: { applicationId: application.id, reason: "PERIOD_OUT_OF_WINDOW" },
    });
    return;
  }
  const { chain } = config;
  const registry = chain.deployments.attestationRegistry;
  const salt = newSalt();
  const nullifier: Hex = `0x${input.nullifier}`;
  const message = {
    applicationRef: loanIdOf(application.applicationRef),
    commitment: saltedCommitment(salt, {
      claimIdentifier: input.claimIdentifier,
    }),
    periodEnd: BigInt(periodEnd),
    nullifier,
    verifierKind: VERIFIER_KIND_DEV,
    deadline: BigInt(nowS + ATTESTATION_TTL_S),
  };
  const signature = await privateKeyToAccount(
    chain.keys.attestor,
  ).signTypedData({
    domain: {
      ...DOMAIN,
      chainId: chain.chainId,
      verifyingContract: registry,
    },
    types: ATTESTATION_TYPES,
    primaryType: "Attestation",
    message,
  });
  const job = await enqueue(tx, {
    kind: "record",
    idempotencyKey: `record:${sourceProofId}`,
    // The signature carries the authority; any sender may submit it.
    sender: "relayer",
    address: registry,
    abi: "attestationRegistry",
    functionName: "record",
    args: [message, signature],
    applicationId: application.id,
  });
  await tx.insert(attestations).values({
    sourceProofId,
    applicationId: application.id,
    commitment: message.commitment,
    saltEnc: encryptJson(config.columnKey, salt),
    periodEnd,
    nullifier,
    relayerJobId: job.id,
  });
}

/**
 * Runs when a `record` job is confirmed: keeps the attestation id from the
 * registry's own `AttestationRecorded` event, which must name this proof's
 * nullifier and this application's loan id.
 */
export function recordConfirmed(registry: Address): JobHandler {
  return async (tx, job, receipt) => {
    const [row] = await tx
      .select({
        id: attestations.id,
        nullifier: attestations.nullifier,
        applicationId: attestations.applicationId,
        sourceProofId: attestations.sourceProofId,
        applicationRef: applications.applicationRef,
      })
      .from(attestations)
      .innerJoin(applications, eq(applications.id, attestations.applicationId))
      .where(eq(attestations.relayerJobId, job.id));
    if (!row) throw new Error("no attestation belongs to this job");
    const loanId = loanIdOf(row.applicationRef);
    // Another contract can log any event: only the registry's own counts.
    const recorded = receipt.logs.find(
      (log) =>
        log.address === registry &&
        log.eventName === "AttestationRecorded" &&
        isRecord(log.args) &&
        lower(log.args.id) === row.nullifier &&
        lower(log.args.applicationRef) === loanId,
    );
    if (!recorded || !isRecord(recorded.args)) {
      throw new Error("no matching AttestationRecorded event");
    }
    await tx
      .update(attestations)
      .set({ attestationId: lower(recorded.args.id) })
      .where(eq(attestations.id, row.id));
    await audit(tx, {
      actorUserId: null,
      action: "attestation.recorded",
      objectType: "source_proof",
      objectId: row.sourceProofId,
      meta: { applicationId: row.applicationId, jobId: job.id },
    });
  };
}

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
