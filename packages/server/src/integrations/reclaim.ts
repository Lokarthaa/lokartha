import { timingSafeEqual } from "node:crypto";
import {
  checkBoundClaim,
  type ProofExpectation,
  type ProofVerifier,
  type SourceKind,
  type VerifyResult,
} from "@lokartha/shared";
import {
  type CallbackBody,
  type ReceivedDelivery,
  ReclaimVerification,
  type ResultProofOutcome,
} from "@reclaimprotocol/client";
import { getAddress, isAddress, isHex } from "viem";
import type { IntegrationsConfig } from "./config";

type ReclaimConfig = NonNullable<IntegrationsConfig["reclaim"]>;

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
 * The two calls the app makes to Reclaim Builder. Routes take it as a
 * dependency so tests never reach the network.
 */
export interface ReclaimGateway {
  start: typeof startReclaim;
  receive: typeof receiveReclaim;
}

/** Builder's SDK client. */
export const builderReclaim: ReclaimGateway = {
  start: (config, input) => startReclaim(config, input),
  receive: (config, body, expectedSessionId) =>
    receiveReclaim(config, body, expectedSessionId),
};

const client = (config: ReclaimConfig) =>
  ReclaimVerification.create({ orgSecret: config.orgSecret });

/**
 * Starts a Builder verification session for one evidence source. The session
 * context carries the application and applicant references, exactly like the
 * demo proofs, so the same intake checks apply; Builder echoes it back in the
 * signed result. Returns the URL the borrower opens (QR on desktop, link on
 * mobile). Builder takes no per-session callback or redirect URL: results go
 * to the organization's callback subscription.
 */
export async function startReclaim(
  config: ReclaimConfig,
  input: {
    kind: SourceKind;
    applicationRef: string;
    applicantRef: string;
  },
): Promise<{ requestUrl: string; sessionId: string }> {
  const providerId = config.providers[input.kind];
  if (!providerId) throw new Error(`no Reclaim provider for ${input.kind}`);
  const session = await client(config).sessions.create({
    providers: [{ providerId }],
    context: {
      applicationRef: input.applicationRef,
      applicantRef: input.applicantRef,
    },
  });
  return { requestUrl: session.verificationUrl, sessionId: session.id };
}

/**
 * The session id a delivery says it belongs to. The envelope is
 * unauthenticated, so this only finds our own row; `receiveReclaim` is given
 * the id from that row, never the one in the body.
 */
export function deliverySessionId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const { sessionId } = body as { sessionId?: unknown };
  return typeof sessionId === "string" && sessionId.length > 0
    ? sessionId
    : null;
}

/**
 * Checks a delivery from Builder: a lifecycle event, or a signed result whose
 * issuer, audience, session and every proof were verified. Throws
 * `ResultVerificationError` for an invalid result; any other error is a
 * configuration or network problem.
 */
export function receiveReclaim(
  config: ReclaimConfig,
  body: unknown,
  expectedSessionId: string,
): Promise<ReceivedDelivery> {
  return client(config).results.receive(body as CallbackBody, {
    reclaimSessionId: expectedSessionId,
    expectedAud: config.orgId,
  });
}

const isText = (value: unknown): value is string => typeof value === "string";

/**
 * Checks one proof of a verified Builder result, then runs the same binding,
 * freshness and data checks as the demo proofs. `receive` already verified the
 * attestor signatures, the provider's request and the session binding, so only
 * `proof.data` is read: `publicData` and the outer copies are not trusted. The
 * provider must extract the source as a JSON string in a parameter named
 * `data`, in the shape of the matching schema.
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
    if (!proof || typeof proof !== "object") {
      return { ok: false, reason: "MALFORMED" };
    }
    const entry = proof as Partial<ResultProofOutcome>;
    if (entry.providerId !== providerId) {
      return { ok: false, reason: "UNKNOWN_PROVIDER" };
    }
    if (entry.proofValid !== true) {
      return { ok: false, reason: "BAD_SIGNATURE" };
    }
    const context = entry.data?.context;
    const data = entry.data?.extractedParameters?.data;
    const identifier = entry.proof?.identifier;
    const timestampS = entry.proof?.claimData?.timestampS;
    const attestor = entry.attestorAddress ?? entry.attestorAddresses?.[0];
    if (
      !isText(context?.applicationRef) ||
      !isText(context?.applicantRef) ||
      !isText(data) ||
      !isText(identifier) ||
      !isHex(identifier) ||
      typeof timestampS !== "number" ||
      !isText(attestor) ||
      !isAddress(attestor)
    ) {
      return { ok: false, reason: "MALFORMED" };
    }
    return checkBoundClaim(
      {
        kind: this.kind,
        claim: {
          applicationRef: context.applicationRef,
          applicantRef: context.applicantRef,
          data,
          month: null,
        },
        timestampS,
        claimIdentifier: identifier,
        witness: getAddress(attestor),
      },
      expect,
    );
  }
}
