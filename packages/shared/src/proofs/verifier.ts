import { type Address, type Hex, recoverMessageAddress } from "viem";
import { z } from "zod";
import { IdebReport } from "../credit/ideb";
import { BankStatement, PayrollSlips, QrisSettlements } from "../evidence";
import { claimIdentifier, serializeClaim } from "./claim";
import {
  BindingRef,
  DevProofSchema,
  PROVIDERS,
  type SourceKind,
} from "./types";

export const DEFAULT_MAX_AGE_S = 86_400;
/** How far ahead of the verifier clock a proof timestamp may be. */
export const MAX_FUTURE_SKEW_S = 300;
/** A bank statement shorter than this many days (inclusive) is incomplete. */
const MIN_BANK_PERIOD_DAYS = 90;
const MIN_PAYROLL_SLIPS = 3;
const MS_PER_DAY = 86_400_000;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** In the order the checks run; the first failing check is the one reported. */
export type ProofRejectReason =
  | "MALFORMED"
  | "UNKNOWN_PROVIDER"
  | "IDENTIFIER_MISMATCH"
  | "BAD_SIGNATURE"
  | "UNTRUSTED_WITNESS"
  | "WRONG_APPLICATION"
  | "WRONG_APPLICANT"
  | "STALE"
  | "FUTURE_TIMESTAMP"
  | "MALFORMED_DATA"
  | "INCOMPLETE";

export interface ProofExpectation {
  applicationRef: string;
  applicantRef: string;
  nowS: number;
  /** Maximum proof age in seconds; defaults to 86_400. */
  maxAgeS?: number;
  trustedWitnesses: Record<SourceKind, Address[]>;
  /**
   * `YYYY-MM`: the proof must be the per-month proof for exactly this month.
   * A mismatch, or a month present on only one side, is reported as
   * WRONG_APPLICATION. The API must set this month itself from the
   * application, never from the proof.
   */
  month?: string;
}

export type VerifiedSource =
  | { kind: "bank"; data: BankStatement }
  | { kind: "qris"; data: QrisSettlements }
  | { kind: "payroll"; data: PayrollSlips }
  | { kind: "ideb"; data: IdebReport };

/**
 * The on-chain nullifier is HMAC(`claimIdentifier`), computed by the API; it is
 * never derived from an account number or a stable identity.
 * `accountFingerprint` feeds the off-chain account-reuse check, which the API
 * HMACs into `account_fingerprints`. It is set for bank proofs only and carries
 * no period, so full-statement and per-month proofs of one account match.
 */
export type VerifyResult =
  | {
      ok: true;
      source: VerifiedSource;
      claimIdentifier: Hex;
      accountFingerprint: string | null;
      /** The `month` of the proof url, or null for a full-period proof. */
      month: string | null;
      /** The recovered signer, checksummed. */
      witness: Address;
      timestampS: number;
    }
  | { ok: false; reason: ProofRejectReason };

export interface ProofVerifier {
  verify(proof: unknown, expect: ProofExpectation): Promise<VerifyResult>;
}

export const reject = (reason: ProofRejectReason): VerifyResult => ({
  ok: false,
  reason,
});

const ClaimContext = z.object({
  contextMessage: z.string(),
  extractedParameters: z.object({ data: z.string() }),
});
const ContextMessage = z.object({
  applicationRef: z.string(),
  applicantRef: z.string(),
});
const ClaimParameters = z.object({ url: z.string() });

export interface ParsedClaim {
  applicationRef: string;
  applicantRef: string;
  data: string;
  /** The `month` query parameter of the proved url, if any. */
  month: string | null;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function queryMonth(url: string): string | null | undefined {
  try {
    const months = new URL(url).searchParams.getAll("month");
    if (months.length > 1) return undefined;
    return months[0] ?? null;
  } catch {
    return undefined;
  }
}

/** Everything the later checks read from the signed parameters and context. */
function parseClaim(parameters: string, context: string): ParsedClaim | null {
  const params = ClaimParameters.safeParse(parseJson(parameters));
  const ctx = ClaimContext.safeParse(parseJson(context));
  if (!params.success || !ctx.success) return null;
  const message = ContextMessage.safeParse(parseJson(ctx.data.contextMessage));
  const month = queryMonth(params.data.url);
  if (!message.success || month === undefined) return null;
  return {
    applicationRef: message.data.applicationRef,
    applicantRef: message.data.applicantRef,
    data: ctx.data.extractedParameters.data,
    month,
  };
}

function kindOf(provider: string): SourceKind | undefined {
  const kinds = Object.keys(PROVIDERS) as SourceKind[];
  return kinds.find((kind) => PROVIDERS[kind] === provider);
}

export const sameAddress = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

function sameBinding(expected: string, actual: string): boolean {
  return BindingRef.safeParse(expected).success && expected === actual;
}

/** Whether the expected month matches the proved url, both absent counting as a match. */
function sameMonth(
  expected: string | undefined,
  actual: string | null,
): boolean {
  if (expected === undefined) return actual === null;
  return MONTH.test(expected) && expected === actual;
}

export async function recoverSigner(
  claim: Parameters<typeof serializeClaim>[0],
  signature: Hex,
): Promise<Address | undefined> {
  try {
    return await recoverMessageAddress({
      message: serializeClaim(claim),
      signature,
    });
  } catch {
    return undefined;
  }
}

function parseSource(kind: SourceKind, data: string): VerifiedSource | null {
  const json = parseJson(data);
  switch (kind) {
    case "bank": {
      const parsed = BankStatement.safeParse(json);
      return parsed.success ? { kind, data: parsed.data } : null;
    }
    case "qris": {
      const parsed = QrisSettlements.safeParse(json);
      return parsed.success ? { kind, data: parsed.data } : null;
    }
    case "payroll": {
      const parsed = PayrollSlips.safeParse(json);
      return parsed.success ? { kind, data: parsed.data } : null;
    }
    case "ideb": {
      const parsed = IdebReport.safeParse(json);
      return parsed.success ? { kind, data: parsed.data } : null;
    }
  }
}

/** True when every date of a per-month payload falls inside the month. */
function datesInMonth(source: VerifiedSource, month: string): boolean {
  const inside = (date: string): boolean => date.startsWith(`${month}-`);
  switch (source.kind) {
    case "bank":
      return (
        inside(source.data.periodStart) &&
        inside(source.data.periodEnd) &&
        source.data.transactions.every((tx) => inside(tx.date))
      );
    case "qris":
      return source.data.settlements.every((s) => inside(s.date));
    case "payroll":
    case "ideb":
      return true;
  }
}

function inclusiveDays(from: string, to: string): number {
  return (
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      MS_PER_DAY +
    1
  );
}

function isComplete(source: VerifiedSource, month: string | null): boolean {
  switch (source.kind) {
    case "bank":
      return (
        month !== null ||
        inclusiveDays(source.data.periodStart, source.data.periodEnd) >=
          MIN_BANK_PERIOD_DAYS
      );
    case "qris":
      return source.data.settlements.length > 0;
    case "payroll":
      return source.data.slips.length >= MIN_PAYROLL_SLIPS;
    case "ideb":
      return true;
  }
}

/** Only a bank account is a reuse key; merchant and employer names can repeat across people. */
function accountFingerprintOf(source: VerifiedSource): string | null {
  return source.kind === "bank" ? source.data.accountFingerprint : null;
}

export function isTrustedWitness(
  expect: ProofExpectation,
  kind: SourceKind,
  signer: Address,
): boolean {
  const configured = expect.trustedWitnesses?.[kind];
  const trusted = Array.isArray(configured) ? configured : [];
  return trusted.some((a) => sameAddress(a, signer));
}

/** Whether a month query may appear on this kind's url: per-month bank and QRIS proofs only. */
export const allowsMonth = (kind: SourceKind): boolean =>
  kind === "bank" || kind === "qris";

/**
 * The checks every verifier runs once the claim is authentic and the signer is
 * trusted: binding and month, freshness, payload shape, completeness, result.
 * In order: WRONG_APPLICATION, WRONG_APPLICANT, STALE, FUTURE_TIMESTAMP,
 * MALFORMED_DATA, INCOMPLETE.
 */
export function finishVerification(args: {
  kind: SourceKind;
  claim: ParsedClaim;
  expect: ProofExpectation;
  signer: Address;
  claimIdentifier: Hex;
  timestampS: number;
}): VerifyResult {
  const { kind, claim, expect, signer, timestampS } = args;
  if (
    !sameBinding(expect.applicationRef, claim.applicationRef) ||
    !sameMonth(expect.month, claim.month)
  ) {
    return reject("WRONG_APPLICATION");
  }
  if (!sameBinding(expect.applicantRef, claim.applicantRef)) {
    return reject("WRONG_APPLICANT");
  }

  const maxAgeS = expect.maxAgeS ?? DEFAULT_MAX_AGE_S;
  // Fail closed on a clock or age limit that cannot be trusted.
  if (
    !Number.isSafeInteger(expect.nowS) ||
    !Number.isFinite(maxAgeS) ||
    maxAgeS <= 0 ||
    expect.nowS - timestampS > maxAgeS
  ) {
    return reject("STALE");
  }
  if (timestampS - expect.nowS > MAX_FUTURE_SKEW_S) {
    return reject("FUTURE_TIMESTAMP");
  }

  const source = parseSource(kind, claim.data);
  if (source === null) return reject("MALFORMED_DATA");
  if (claim.month !== null && !datesInMonth(source, claim.month)) {
    return reject("MALFORMED_DATA");
  }
  if (!isComplete(source, claim.month)) return reject("INCOMPLETE");

  return {
    ok: true,
    source,
    claimIdentifier: args.claimIdentifier,
    accountFingerprint: accountFingerprintOf(source),
    month: claim.month,
    witness: signer,
    timestampS,
  };
}

/** Verifies dev proofs signed by demo-source witness keys. Pure: no I/O, never throws. */
export class DevProofVerifier implements ProofVerifier {
  async verify(
    proof: unknown,
    expect: ProofExpectation,
  ): Promise<VerifyResult> {
    const parsedProof = DevProofSchema.safeParse(proof);
    if (!parsedProof.success) return reject("MALFORMED");
    const { claimData, witnesses, extractedParameterValues } = parsedProof.data;
    const signature = parsedProof.data.signatures[0];
    const witness = witnesses[0];
    if (signature === undefined || witness === undefined) {
      return reject("MALFORMED");
    }
    const claim = parseClaim(claimData.parameters, claimData.context);
    if (claim === null) return reject("MALFORMED");

    const kind = kindOf(claimData.provider);
    if (kind === undefined) return reject("UNKNOWN_PROVIDER");
    // A month applies to per-month bank and QRIS proofs only.
    if (claim.month !== null && !allowsMonth(kind)) {
      return reject("MALFORMED");
    }

    const recomputed = claimIdentifier(
      claimData.provider,
      claimData.parameters,
      claimData.context,
    );
    if (
      parsedProof.data.identifier !== claimData.identifier ||
      claimData.identifier !== recomputed ||
      extractedParameterValues.data !== claim.data
    ) {
      return reject("IDENTIFIER_MISMATCH");
    }

    const signer = await recoverSigner(
      {
        identifier: claimData.identifier,
        owner: claimData.owner,
        timestampS: claimData.timestampS,
        epoch: claimData.epoch,
      },
      signature,
    );
    if (
      signer === undefined ||
      !sameAddress(signer, claimData.owner) ||
      !sameAddress(signer, witness.id)
    ) {
      return reject("BAD_SIGNATURE");
    }
    if (!isTrustedWitness(expect, kind, signer)) {
      return reject("UNTRUSTED_WITNESS");
    }

    return finishVerification({
      kind,
      claim,
      expect,
      signer,
      claimIdentifier: claimData.identifier,
      timestampS: claimData.timestampS,
    });
  }
}
