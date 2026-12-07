import { randomBytes } from "node:crypto";
import type { PersonaData, SourceKind } from "@lokartha/shared";
import type {
  ReceivedDelivery,
  ResultProofOutcome,
} from "@reclaimprotocol/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Mock, vi } from "vitest";
import type { ReclaimGateway } from "../integrations/reclaim";
import { TEST_NOW_S } from "./auth";
import { payloadOf } from "./proofs";

/** The Builder organization the tests run as. */
export const RECLAIM_TEST = {
  orgSecret: "rorg_test_secret",
  orgId: "org-test-1",
  providers: { bank: "prov-bank", qris: "prov-qris", invoice: "prov-invoice" },
};

/** A Builder session id (UUID v7 shape). */
export const SESSION_ID = "019e0000-0000-7000-8000-000000000001";

export type FakeReclaim = ReclaimGateway & {
  start: Mock<ReclaimGateway["start"]>;
  receive: Mock<ReclaimGateway["receive"]>;
};

/** A gateway that answers from memory: `start` opens `SESSION_ID`, `receive` is told what to return. */
export function fakeReclaim(sessionId: string = SESSION_ID): FakeReclaim {
  return {
    start: vi.fn<ReclaimGateway["start"]>(async () => ({
      requestUrl: `https://verify.test/?sessionId=${sessionId}&api=2`,
      sessionId,
    })),
    receive: vi.fn<ReclaimGateway["receive"]>(),
  };
}

/**
 * One entry of a verified result's `proofs`, in the shape `results.receive`
 * returns for a proven provider.
 */
export function proofOutcome(options: {
  providerId?: string;
  applicationRef: string;
  applicantRef: string;
  /** The extracted `data` parameter: the source as a JSON string. */
  data: string;
  timestampS?: number;
  identifier?: string;
  attestor?: string;
}): ResultProofOutcome {
  const identifier =
    options.identifier ?? `0x${randomBytes(32).toString("hex")}`;
  const attestor =
    options.attestor ?? privateKeyToAccount(generatePrivateKey()).address;
  const timestampS = options.timestampS ?? TEST_NOW_S - 60;
  const context = {
    applicationRef: options.applicationRef,
    applicantRef: options.applicantRef,
    reclaimSessionId: SESSION_ID,
    providerHash: "0xabc",
  };
  return {
    providerId: options.providerId ?? RECLAIM_TEST.providers.bank,
    resolvedVersion: "1.0.0",
    proofValid: true,
    attestorAddress: attestor,
    attestorAddresses: [attestor],
    proofHashes: ["0xdef"],
    proof: {
      identifier,
      claimData: {
        provider: "http",
        parameters: "{}",
        owner: attestor,
        timestampS,
        context: JSON.stringify({ ...context, extractedParameters: {} }),
        identifier,
        epoch: 1,
      },
      signatures: ["0xsig"],
      witnesses: [{ id: attestor, url: "wss://attestor.test/ws" }],
      extractedParameterValues: { data: options.data },
    },
    data: { context, extractedParameters: { data: options.data } },
    publicData: null,
  };
}

/** A proof of `persona`'s `kind` data, bound to the references. */
export function personaOutcome(
  persona: PersonaData,
  kind: SourceKind,
  binding: { applicationRef: string; applicantRef: string },
  overrides: Partial<Parameters<typeof proofOutcome>[0]> = {},
): ResultProofOutcome {
  return proofOutcome({
    ...binding,
    data: JSON.stringify(payloadOf(persona, kind)),
    ...overrides,
  });
}

/** What `results.receive` returns for a signed result. */
export function resultDelivery(
  proofs: ResultProofOutcome[],
  status: "success" | "rejected" | "error" | "cancelled" = "success",
  sessionId: string = SESSION_ID,
): ReceivedDelivery {
  return {
    kind: "result",
    result: {
      payload: {
        iss: "https://build.reclaimprotocol.org",
        sub: sessionId,
        aud: RECLAIM_TEST.orgId,
        reclaimSessionId: sessionId,
        verification_session: { status },
      },
      reclaimSessionId: sessionId,
      proofs,
    },
  };
}

/** The envelope Builder POSTs to the callback URL; the signed part is opaque here. */
export const envelope = (
  event: string,
  sessionId: string | null = SESSION_ID,
) => ({
  ...(sessionId === null ? {} : { sessionId }),
  event,
  timestamp: new Date(TEST_NOW_S * 1000).toISOString(),
  data: "{}",
});
