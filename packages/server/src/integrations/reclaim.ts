import { createHmac, timingSafeEqual } from "node:crypto";
import {
  checkBoundClaim,
  type ProofExpectation,
  type ProofVerifier,
  type SourceKind,
  type VerifyResult,
} from "@lokartha/shared";
import {
  type Proof,
  ReclaimProofRequest,
  verifyProof,
} from "@reclaimprotocol/js-sdk";
import { getAddress, isAddress, isHex } from "viem";
import type { IntegrationsConfig } from "./config";

type ReclaimConfig = NonNullable<IntegrationsConfig["reclaim"]>;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * The callback token: an HMAC of the application and the source, so a
 * callback URL cannot be pointed at another application. The proof itself is
 * also bound to the application through its context message.
 */
export function reclaimCallbackToken(
  key: Uint8Array,
  applicationId: string,
  kind: SourceKind,
): string {
  return createHmac("sha256", key)
    .update(`reclaim:${applicationId}:${kind}`)
    .digest("hex");
}

export function sameToken(
  expected: string,
  given: string | undefined,
): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Starts a Reclaim verification for one evidence source. The context message
 * carries the application and applicant references, exactly like the demo
 * proofs, so the same intake checks apply. Returns the URL the borrower opens
 * (QR on desktop, App Clip / portal on mobile).
 */
export async function startReclaim(
  config: ReclaimConfig,
  input: {
    kind: SourceKind;
    applicationRef: string;
    applicantRef: string;
    callbackUrl: string;
    redirectUrl: string;
  },
): Promise<{ requestUrl: string; sessionId: string }> {
  const providerId = config.providers[input.kind];
  if (!providerId) throw new Error(`no Reclaim provider for ${input.kind}`);
  const request = await ReclaimProofRequest.init(
    config.appId,
    config.appSecret,
    providerId,
  );
  request.setContext(
    ZERO_ADDRESS,
    JSON.stringify({
      applicationRef: input.applicationRef,
      applicantRef: input.applicantRef,
    }),
  );
  request.setAppCallbackUrl(input.callbackUrl, true);
  request.setRedirectUrl(input.redirectUrl);
  return {
    requestUrl: await request.getRequestUrl(),
    sessionId: request.getSessionId(),
  };
}

/** The proofs in a callback body: one proof, or several for cascading providers. */
export function proofsOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  return body && typeof body === "object" ? [body] : [];
}

function parseJson(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a real Reclaim proof for one evidence source with the SDK
 * (witness signatures, the provider's request spec and the TEE attestation
 * bound to our app secret), then runs the same binding, freshness and data
 * checks as the demo proofs. The provider must extract the source as a JSON
 * string in a parameter named `data`, in the shape of the matching schema.
 */
export class ReclaimProofVerifier implements ProofVerifier {
  constructor(
    private readonly config: ReclaimConfig,
    private readonly kind: SourceKind,
  ) {}

  async verify(
    proof: unknown,
    expect: ProofExpectation,
  ): Promise<VerifyResult> {
    const providerId = this.config.providers[this.kind];
    if (!providerId) return { ok: false, reason: "UNKNOWN_PROVIDER" };
    const candidate = proof as Proof;
    if (
      !candidate ||
      typeof candidate !== "object" ||
      typeof candidate.identifier !== "string" ||
      !candidate.claimData
    ) {
      return { ok: false, reason: "MALFORMED" };
    }
    let result: Awaited<ReturnType<typeof verifyProof>>;
    try {
      result = await verifyProof(candidate, {
        providerId,
        teeAttestation: { appSecret: this.config.appSecret },
      });
    } catch {
      return { ok: false, reason: "BAD_SIGNATURE" };
    }
    if (!result.isVerified) return { ok: false, reason: "BAD_SIGNATURE" };

    const context = parseJson(candidate.claimData.context);
    const message = parseJson(context?.contextMessage);
    const data =
      result.data[0]?.extractedParameters?.data ??
      (context?.extractedParameters as Record<string, string> | undefined)
        ?.data;
    if (
      typeof message?.applicationRef !== "string" ||
      typeof message?.applicantRef !== "string" ||
      typeof data !== "string"
    ) {
      return { ok: false, reason: "MALFORMED" };
    }
    const witness = candidate.witnesses?.[0]?.id ?? candidate.claimData.owner;
    if (!isHex(candidate.identifier) || !isAddress(witness)) {
      return { ok: false, reason: "MALFORMED" };
    }
    return checkBoundClaim(
      {
        kind: this.kind,
        claim: {
          applicationRef: message.applicationRef,
          applicantRef: message.applicantRef,
          data,
          month: null,
        },
        timestampS: candidate.claimData.timestampS,
        claimIdentifier: candidate.identifier,
        witness: getAddress(witness),
      },
      expect,
    );
  }
}
