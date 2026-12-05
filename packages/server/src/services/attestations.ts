import { addDays, type VerifiedSource } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loanIdOf, newSalt, saltedCommitment } from "../chain/ids";
import type { ApiConfig } from "../config";
import { encryptJson, hmacHex } from "../crypto";
import type { Db } from "../db/client";
import {
  type ATTESTED_KINDS,
  applications,
  attestations,
  VERIFIER_KIND_DEV,
  VERIFIER_KIND_RECLAIM,
  type VerifierKind,
} from "../db/schema";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";

export type AttestedKind = (typeof ATTESTED_KINDS)[number];

/** How long the signed attestation may wait to be sent. */
export const ATTESTATION_TTL_S = 3_600;

/** The EIP-712 domain name and version of the registry, as the contract defines them. */
export const ATTESTATION_DOMAIN = {
  name: "Lokartha Attestation Registry",
  version: "1",
} as const;
export const ATTESTATION_TYPES = {
  Attestation: [
    { name: "applicationRef", type: "bytes32" },
    { name: "commitment", type: "bytes32" },
    { name: "periodEnd", type: "uint64" },
    { name: "nullifier", type: "bytes32" },
    { name: "verifierKind", type: "uint8" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

type AttestationConfig = Pick<
  ApiConfig,
  "columnKey" | "nullifierKey" | "chain"
>;

const midnightAfter = (isoDate: string): number =>
  Date.parse(`${addDays(isoDate, 1)}T00:00:00Z`) / 1000;

/**
 * Epoch seconds at 00:00 UTC of the day after the evidence period of an
 * assembled source: the end of the bank statement, the last QRIS settlement,
 * or the last day of the last payroll month. Null for iDeb (never attested)
 * and for a source with no dated entry.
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

/**
 * The registry's `verifierKind` of an attestation over `proofs`: Reclaim only
 * when every proof behind it was verified as Reclaim, dev otherwise. The lowest
 * assurance among the proofs wins, so a dev proof is never attested as Reclaim.
 */
export function attestationVerifierKind(
  proofs: readonly { verifierKind?: VerifierKind }[],
): VerifierKind {
  const allReclaim =
    proofs.length > 0 &&
    proofs.every((proof) => proof.verifierKind === VERIFIER_KIND_RECLAIM);
  return allReclaim ? VERIFIER_KIND_RECLAIM : VERIFIER_KIND_DEV;
}

export interface NewAttestation {
  application: { id: string; applicationRef: string };
  kind: AttestedKind;
  /** The claim identifiers of the proofs the assembled evidence was built from. */
  claimIdentifiers: string[];
  /** The registry's `verifierKind`: see `attestationVerifierKind`. */
  verifierKind: VerifierKind;
  periodEnd: number;
  nowS: number;
}

/**
 * Signs the attestation of one kind of assembled evidence with the ATTESTOR
 * key and queues `AttestationRegistry.record`, in the transaction that
 * assembled it.
 *
 * Only a salted commitment of the kind and its claim identifiers, an HMAC
 * nullifier and the period end go on chain: nothing there derives from a
 * name, an account or a reference of the applicant.
 *
 * The nullifier is keyed over the kind and the sorted claim identifiers, so
 * the same evidence always names the same attestation: asking again changes
 * nothing, and new evidence is a new attestation.
 */
export async function enqueueAttestation(
  tx: Db,
  config: AttestationConfig,
  input: NewAttestation,
): Promise<void> {
  const { application, kind, nowS } = input;
  const claimIdentifiers = [...input.claimIdentifiers].sort();
  const nullifier: Hex = `0x${hmacHex(
    config.nullifierKey,
    `attest:${kind}:${claimIdentifiers.join(",")}`,
  )}`;
  const [existing] = await tx
    .select({ id: attestations.id })
    .from(attestations)
    .where(
      and(
        eq(attestations.applicationId, application.id),
        eq(attestations.kind, kind),
        eq(attestations.nullifier, nullifier),
      ),
    );
  if (existing) return;

  const { chain } = config;
  const registry = chain.deployments.attestationRegistry;
  const salt = newSalt();
  // The registry refuses a period that has not ended yet, so a statement
  // ending today is attested as ending now.
  const periodEnd = Math.min(input.periodEnd, nowS);
  const message = {
    applicationRef: loanIdOf(application.applicationRef),
    commitment: saltedCommitment(salt, { kind, claimIdentifiers }),
    periodEnd: BigInt(periodEnd),
    nullifier,
    verifierKind: input.verifierKind,
    deadline: BigInt(nowS + ATTESTATION_TTL_S),
  };
  const signature = await privateKeyToAccount(
    chain.keys.attestor,
  ).signTypedData({
    domain: {
      ...ATTESTATION_DOMAIN,
      chainId: chain.chainId,
      verifyingContract: registry,
    },
    types: ATTESTATION_TYPES,
    primaryType: "Attestation",
    message,
  });
  const job = await enqueue(tx, {
    kind: "record",
    idempotencyKey: `record:${application.id}:${kind}:${nullifier}`,
    // The signature carries the authority; any sender may submit it.
    sender: "relayer",
    address: registry,
    abi: "attestationRegistry",
    functionName: "record",
    args: [message, signature],
    applicationId: application.id,
  });
  await tx.insert(attestations).values({
    applicationId: application.id,
    kind,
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
      objectType: "attestation",
      objectId: row.id,
      meta: { applicationId: row.applicationId, jobId: job.id },
    });
  };
}

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
