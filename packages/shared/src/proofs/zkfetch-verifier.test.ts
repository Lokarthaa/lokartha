import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical";
import { generatePersona } from "../personas";
import { claimIdentifier, serializeClaim } from "./claim";
import type { ProofExpectation } from "./verifier";
import { ZkFetchProofVerifier, zkFetchSpec } from "./zkfetch-verifier";

const ORIGIN = "https://sources.example";
const BANK_URL = `${ORIGIN}/bank/api/statement`;
const QRIS_URL = `${ORIGIN}/qris/api/settlements`;
const BINDING = {
  applicationRef: "app-ref-0001",
  applicantRef: "applicant-ref-0001",
};
const NOW = 1_800_000_000;
const KEY = generatePrivateKey();
const ATTESTOR: Address = privateKeyToAccount(KEY).address;
const persona = generatePersona("warung_qris_lancar");

const verifier = new ZkFetchProofVerifier({
  sources: { bank: { url: BANK_URL }, qris: { url: QRIS_URL } },
});

const expectation = (
  over: Partial<ProofExpectation> = {},
): ProofExpectation => ({
  ...BINDING,
  nowS: NOW,
  trustedWitnesses: {
    bank: [ATTESTOR],
    qris: [ATTESTOR],
    payroll: [],
    ideb: [],
  },
  ...over,
});

interface Edit {
  url?: string;
  method?: string;
  kind?: "bank" | "qris";
  parameters?: (p: Record<string, unknown>) => Record<string, unknown>;
  context?: (c: Record<string, unknown>) => Record<string, unknown>;
  data?: string;
  key?: Hex;
  timestampS?: number;
}

/** A proof shaped like zkFetch's, the binding carried in `contextMessage`. */
async function proofOf(kind: "bank" | "qris", edit: Edit = {}) {
  const witness = privateKeyToAccount(edit.key ?? KEY);
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const timestampS = edit.timestampS ?? NOW - 60;
  const data =
    edit.data ??
    canonicalJson(kind === "bank" ? persona.statement : persona.qris);
  const spec = zkFetchSpec(edit.kind ?? kind);
  const parameters = canonicalJson(
    (edit.parameters ?? ((p) => p))({
      url:
        edit.url ??
        `${kind === "bank" ? BANK_URL : QRIS_URL}?variant=x&seed=1&t=abc`,
      method: edit.method ?? "GET",
      ...spec,
    }),
  );
  const context = canonicalJson(
    (edit.context ?? ((c) => c))({
      contextAddress: "0x0000000000000000000000000000000000000000",
      contextMessage: JSON.stringify(BINDING),
      extractedParameters: { data },
    }),
  );
  const identifier = claimIdentifier("http", parameters, context);
  const signature = await witness.signMessage({
    message: serializeClaim({ identifier, owner, timestampS, epoch: 1 }),
  });
  return {
    identifier,
    claimData: {
      provider: "http",
      parameters,
      owner,
      timestampS,
      context,
      identifier,
      epoch: 1,
    },
    signatures: [signature],
    witnesses: [{ id: witness.address, url: "https://attestor.invalid/x" }],
    extractedParameterValues: { data },
  };
}

describe("ZkFetchProofVerifier", () => {
  it("accepts a bank proof of the link the server fetched", async () => {
    const result = await verifier.verify(await proofOf("bank"), expectation());
    expect(result).toMatchObject({ ok: true, source: { kind: "bank" } });
  });

  it("accepts a QRIS proof", async () => {
    const result = await verifier.verify(await proofOf("qris"), expectation());
    expect(result).toMatchObject({ ok: true, source: { kind: "qris" } });
  });

  it("refuses a proof of a request with another pattern", async () => {
    const proof = await proofOf("bank", {
      parameters: (p) => ({
        ...p,
        responseMatches: [{ type: "regex", value: ".*" }],
      }),
    });
    expect(await verifier.verify(proof, expectation())).toEqual({
      ok: false,
      reason: "UNKNOWN_PROVIDER",
    });
  });

  it("refuses a proof whose redaction reveals more than the pattern", async () => {
    const proof = await proofOf("bank", {
      parameters: (p) => ({ ...p, responseRedactions: [{ regex: ".*" }] }),
    });
    expect(await verifier.verify(proof, expectation())).toEqual({
      ok: false,
      reason: "UNKNOWN_PROVIDER",
    });
  });

  it("refuses the QRIS pattern on the bank link", async () => {
    const proof = await proofOf("bank", { kind: "qris" });
    expect(await verifier.verify(proof, expectation())).toEqual({
      ok: false,
      reason: "UNKNOWN_PROVIDER",
    });
  });

  it("refuses another origin, another path and a POST", async () => {
    for (const edit of [
      { url: "https://evil.example/bank/api/statement" },
      { url: `${ORIGIN}/other/api/statement` },
      { method: "POST" },
    ]) {
      expect(
        await verifier.verify(await proofOf("bank", edit), expectation()),
      ).toEqual({
        ok: false,
        reason: "UNKNOWN_PROVIDER",
      });
    }
  });

  it("refuses an attestor that is not trusted", async () => {
    const proof = await proofOf("bank", { key: generatePrivateKey() });
    expect(await verifier.verify(proof, expectation())).toEqual({
      ok: false,
      reason: "UNTRUSTED_WITNESS",
    });
  });

  it("refuses a proof bound to another application or applicant", async () => {
    const proof = await proofOf("bank");
    expect(
      await verifier.verify(
        proof,
        expectation({ applicationRef: "other-app-9999" }),
      ),
    ).toEqual({ ok: false, reason: "WRONG_APPLICATION" });
    expect(
      await verifier.verify(
        proof,
        expectation({ applicantRef: "other-person-9999" }),
      ),
    ).toEqual({ ok: false, reason: "WRONG_APPLICANT" });
  });

  it("refuses a stale proof", async () => {
    const proof = await proofOf("bank", { timestampS: NOW - 2 * 86_400 });
    expect(await verifier.verify(proof, expectation())).toEqual({
      ok: false,
      reason: "STALE",
    });
  });

  it("refuses data that is not a statement", async () => {
    const proof = await proofOf("bank", { data: '{"accountHolderName":"x"}' });
    expect(await verifier.verify(proof, expectation())).toMatchObject({
      ok: false,
      reason: "MALFORMED_DATA",
    });
  });

  it("refuses a proof whose claim was edited after signing", async () => {
    const proof = await proofOf("bank");
    const edited = {
      ...proof,
      claimData: {
        ...proof.claimData,
        timestampS: proof.claimData.timestampS + 1,
      },
    };
    expect(await verifier.verify(edited, expectation())).toMatchObject({
      ok: false,
    });
  });

  it("refuses something that is not a proof", async () => {
    expect(await verifier.verify({ nope: true }, expectation())).toEqual({
      ok: false,
      reason: "MALFORMED",
    });
  });
});
