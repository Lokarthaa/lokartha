import { generatePersona } from "@lokartha/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_NOW_S } from "../test/auth";
import { DEV_WITNESSES } from "../test/proofs";
import {
  personaOutcome,
  proofOutcome,
  RECLAIM_TEST,
  SESSION_ID,
} from "../test/reclaim";
import {
  deliverySessionId,
  ReclaimProofVerifier,
  sameToken,
  startReclaim,
} from "./reclaim";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("startReclaim", () => {
  it("opens a Builder session for the provider with the references as context", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Response.json(
        {
          id: SESSION_ID,
          verificationUrl: `https://portal.test/?sessionId=${SESSION_ID}&api=2`,
          status: "pending",
        },
        { status: 201 },
      );
    });

    const session = await startReclaim(RECLAIM_TEST, {
      kind: "bank",
      applicationRef: "app-ref-1",
      applicantRef: "applicant-1",
    });

    expect(session).toEqual({
      requestUrl: `https://portal.test/?sessionId=${SESSION_ID}&api=2`,
      sessionId: SESSION_ID,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://build.reclaimprotocol.org/verifications/sessions",
    );
    expect(calls[0]?.init.headers).toMatchObject({
      Authorization: "Bearer rorg_test_secret",
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      providers: [{ providerId: "prov-bank" }],
      context: { applicationRef: "app-ref-1", applicantRef: "applicant-1" },
    });
  });

  it("refuses a source without a provider", async () => {
    await expect(
      startReclaim(RECLAIM_TEST, {
        kind: "payroll",
        applicationRef: "a",
        applicantRef: "b",
      }),
    ).rejects.toThrow("no Reclaim provider for payroll");
  });
});

describe("deliverySessionId", () => {
  it("reads the envelope's session id", () => {
    expect(deliverySessionId({ sessionId: SESSION_ID, event: "x" })).toBe(
      SESSION_ID,
    );
  });

  it.each([
    null,
    undefined,
    "text",
    [],
    {},
    { sessionId: 7 },
    { sessionId: "" },
  ])("finds none in %j", (body) => {
    expect(deliverySessionId(body)).toBeNull();
  });
});

describe("sameToken", () => {
  it("compares in constant time and rejects a missing or different token", () => {
    expect(sameToken("abc", "abc")).toBe(true);
    expect(sameToken("abc", "abd")).toBe(false);
    expect(sameToken("abc", "abcd")).toBe(false);
    expect(sameToken("abc", undefined)).toBe(false);
  });
});

describe("ReclaimProofVerifier", () => {
  const persona = generatePersona("warung_qris_lancar", 1);
  const binding = { applicationRef: "app-ref-1", applicantRef: "applicant-1" };
  const expectation = {
    ...binding,
    nowS: TEST_NOW_S,
    trustedWitnesses: {
      bank: [DEV_WITNESSES.bank],
      qris: [],
      payroll: [],
      ideb: [],
    },
  };
  const verifier = new ReclaimProofVerifier(RECLAIM_TEST, "bank");
  const verify = (proof: unknown) => verifier.verify(proof, expectation);

  it("accepts a verified proof bound to the application", async () => {
    const outcome = personaOutcome(persona, "bank", binding);
    const result = await verify(outcome);
    expect(result).toMatchObject({
      ok: true,
      claimIdentifier: outcome.proof?.identifier,
      timestampS: TEST_NOW_S - 60,
      month: null,
    });
    // The attestor that signed is the witness, checksummed.
    expect(result.ok && result.witness.toLowerCase()).toBe(
      outcome.attestorAddress?.toLowerCase(),
    );
  });

  it("rejects another provider's proof", async () => {
    expect(
      await verify(
        personaOutcome(persona, "bank", binding, { providerId: "prov-other" }),
      ),
    ).toEqual({ ok: false, reason: "UNKNOWN_PROVIDER" });
  });

  it("rejects a source without a provider", async () => {
    const payroll = new ReclaimProofVerifier(RECLAIM_TEST, "payroll");
    expect(
      await payroll.verify(
        personaOutcome(persona, "bank", binding),
        expectation,
      ),
    ).toEqual({ ok: false, reason: "UNKNOWN_PROVIDER" });
  });

  it("rejects a proof that was not valid", async () => {
    const outcome = personaOutcome(persona, "bank", binding);
    expect(await verify({ ...outcome, proofValid: false })).toEqual({
      ok: false,
      reason: "BAD_SIGNATURE",
    });
  });

  it("reads only the verified data, not the public copy", async () => {
    const outcome = personaOutcome(persona, "bank", binding);
    const { data: _data, ...withoutData } = outcome;
    expect(
      await verify({ ...withoutData, publicData: { data: "{}" } }),
    ).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it.each([
    ["a missing proof", null],
    ["a non-object", "proof"],
    [
      "no data parameter",
      { data: { context: binding, extractedParameters: {} } },
    ],
  ])("rejects %s as malformed", async (_name, shape) => {
    const outcome = proofOutcome({ ...binding, data: "{}" });
    const proof =
      typeof shape === "object" && shape !== null
        ? { ...outcome, ...shape }
        : shape;
    expect(await verify(proof)).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("rejects a context without the references", async () => {
    const outcome = personaOutcome(persona, "bank", binding);
    expect(
      await verify({
        ...outcome,
        data: {
          context: { applicationRef: 1 },
          extractedParameters: outcome.data?.extractedParameters,
        },
      }),
    ).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("rejects an identifier that is not hex and an attestor that is not an address", async () => {
    expect(
      await verify(
        personaOutcome(persona, "bank", binding, { identifier: "not-hex" }),
      ),
    ).toEqual({ ok: false, reason: "MALFORMED" });
    expect(
      await verify(
        personaOutcome(persona, "bank", binding, { attestor: "0x123" }),
      ),
    ).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("rejects a proof bound to another application or applicant", async () => {
    expect(
      await verify(
        personaOutcome(persona, "bank", {
          ...binding,
          applicationRef: "other",
        }),
      ),
    ).toEqual({ ok: false, reason: "WRONG_APPLICATION" });
    expect(
      await verify(
        personaOutcome(persona, "bank", { ...binding, applicantRef: "other" }),
      ),
    ).toEqual({ ok: false, reason: "WRONG_APPLICANT" });
  });

  it("rejects a stale proof", async () => {
    expect(
      await verify(
        personaOutcome(persona, "bank", binding, {
          timestampS: TEST_NOW_S - 2 * 86_400,
        }),
      ),
    ).toEqual({ ok: false, reason: "STALE" });
  });

  it("rejects data that is not the source's JSON", async () => {
    expect(
      await verify(proofOutcome({ ...binding, data: "not json" })),
    ).toEqual({ ok: false, reason: "MALFORMED_DATA" });
  });
});
