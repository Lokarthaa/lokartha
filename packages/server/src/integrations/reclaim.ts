import { timingSafeEqual } from "node:crypto";
import {
  checkBoundClaim,
  checkBuilderInvoice,
  type InvoiceVerifyResult,
  type ProofExpectation,
  type ProofVerifier,
  type SourceKind,
  type VerifyResult,
  type ZkFetchKind,
  zkFetchSpec,
} from "@lokartha/shared";
import type {
  CallbackBody,
  ReceivedDelivery,
  ResultProofOutcome,
} from "@reclaimprotocol/client";
import { getAddress, isAddress, isHex } from "viem";
import { RECLAIM_SOURCE_PATHS } from "../config";
import type { IntegrationsConfig, ReclaimKind } from "./config";
import {
  keepTeeLibraryInTemp,
  preloadEsmForRequire,
  ZK_FETCH_ESM_DEPS,
} from "./esm-preload";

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

/** Loaded on first use: if the package fails to load, only these calls fail, not the whole API. */
const client = async (config: ReclaimConfig) => {
  const { ReclaimVerification } = await import("@reclaimprotocol/client");
  return ReclaimVerification.create({ orgSecret: config.orgSecret });
};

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
    kind: ReclaimKind;
    applicationRef: string;
    applicantRef: string;
  },
): Promise<{ requestUrl: string; sessionId: string }> {
  const providerId = config.providers[input.kind];
  if (!providerId) throw new Error(`no Reclaim provider for ${input.kind}`);
  const session = await (await client(config)).sessions.create({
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
export async function receiveReclaim(
  config: ReclaimConfig,
  body: unknown,
  expectedSessionId: string,
): Promise<ReceivedDelivery> {
  const reclaim = await client(config);
  return reclaim.results.receive(body as CallbackBody, {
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

/**
 * The e-Faktur invoice from a verified Builder result: the same envelope
 * checks as `ReclaimProofVerifier`, then the invoice's binding and shape.
 */
export function verifyBuilderInvoice(
  config: ReclaimConfig,
  proof: unknown,
  expect: {
    applicationRef: string;
    applicantRef: string;
    nowS: number;
    maxAgeS?: number;
  },
): InvoiceVerifyResult {
  const providerId = config.providers.invoice;
  if (!providerId) return { ok: false, reason: "UNKNOWN_PROVIDER" };
  if (!proof || typeof proof !== "object") {
    return { ok: false, reason: "MALFORMED" };
  }
  const entry = proof as Partial<ResultProofOutcome>;
  if (entry.providerId !== providerId) {
    return { ok: false, reason: "UNKNOWN_PROVIDER" };
  }
  if (entry.proofValid !== true) return { ok: false, reason: "BAD_SIGNATURE" };
  const context = entry.data?.context;
  const data = entry.data?.extractedParameters?.data;
  const identifier = entry.proof?.identifier;
  const timestampS = entry.proof?.claimData?.timestampS;
  if (
    !isText(context?.applicationRef) ||
    !isText(context?.applicantRef) ||
    !isText(data) ||
    !isText(identifier) ||
    !isHex(identifier) ||
    typeof timestampS !== "number"
  ) {
    return { ok: false, reason: "MALFORMED" };
  }
  return checkBuilderInvoice(
    {
      applicationRef: context.applicationRef,
      applicantRef: context.applicantRef,
      data,
      timestampS,
      claimIdentifier: identifier,
    },
    expect,
  );
}

// ---------------------------------------------------------------- pasted data links (zkFetch)

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_LINK_LENGTH = 2048;

/** Why a pasted link was refused; `null` when it is acceptable. */
export type SourceLinkProblem =
  | "SOURCE_LINK_INVALID"
  | "SOURCE_LINK_ORIGIN"
  | "SOURCE_LINK_WRONG_SOURCE"
  | "SOURCE_LINK_PATH"
  | "SOURCE_LINK_NO_TOKEN";

/** Names the first thing wrong with a pasted link, so the borrower can fix the right one. */
export function diagnoseSourceLink(
  raw: string,
  origin: string,
  kind: ZkFetchKind,
): SourceLinkProblem | null {
  if (raw.length > MAX_LINK_LENGTH) return "SOURCE_LINK_INVALID";
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "SOURCE_LINK_INVALID";
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return "SOURCE_LINK_INVALID";
  }
  if (url.origin !== origin) return "SOURCE_LINK_ORIGIN";
  if (url.pathname !== RECLAIM_SOURCE_PATHS[kind]) {
    // The link of another source, pasted in the wrong box.
    return Object.values(RECLAIM_SOURCE_PATHS).includes(
      url.pathname as (typeof RECLAIM_SOURCE_PATHS)[ZkFetchKind],
    )
      ? "SOURCE_LINK_WRONG_SOURCE"
      : "SOURCE_LINK_PATH";
  }
  if ((url.searchParams.get("t") ?? "") === "") return "SOURCE_LINK_NO_TOKEN";
  return null;
}

/**
 * The link a borrower pasted, or null when it is not a link to the data of
 * this source on the configured origin: https, no credentials or fragment, the
 * exact data path, and the one-time token the source put on it.
 */
export function parseSourceLink(
  raw: string,
  origin: string,
  kind: ZkFetchKind,
): URL | null {
  return diagnoseSourceLink(raw, origin, kind) === null
    ? new URL(raw.trim())
    : null;
}

/** What binds a proof to one application and applicant. */
export interface ProofBinding {
  applicationRef: string;
  applicantRef: string;
}

/** Proves the response of a link by fetching it through a Reclaim attestor. */
export interface ZkFetcher {
  prove(kind: ZkFetchKind, url: URL, binding: ProofBinding): Promise<unknown>;
}

interface ZkFetchClient {
  zkFetch(
    url: string,
    options: {
      method: string;
      context: { contextAddress: string; contextMessage: string };
    },
    secretOptions: ReturnType<typeof zkFetchSpec>,
  ): Promise<unknown>;
}

/**
 * The zkFetch client of this app. The package is loaded on first use: it
 * brings a native attestation library the rest of the server never needs.
 */
export function createZkFetcher(credentials: {
  appId: string;
  appSecret: string;
}): ZkFetcher {
  let client: Promise<ZkFetchClient> | null = null;
  return {
    async prove(kind, url, binding) {
      keepTeeLibraryInTemp();
      client ??= preloadEsmForRequire(
        "@reclaimprotocol/zk-fetch",
        ZK_FETCH_ESM_DEPS,
      )
        .then(() => import("@reclaimprotocol/zk-fetch"))
        .then(
          ({ ReclaimClient }) =>
            new ReclaimClient(
              credentials.appId,
              credentials.appSecret,
            ) as unknown as ZkFetchClient,
        );
      // A load that failed is tried again next time, not kept.
      client.catch(() => {
        client = null;
      });
      return (await client).zkFetch(
        url.toString(),
        {
          method: "GET",
          context: {
            contextAddress: ZERO_ADDRESS,
            contextMessage: JSON.stringify(binding),
          },
        },
        zkFetchSpec(kind),
      );
    },
  };
}
