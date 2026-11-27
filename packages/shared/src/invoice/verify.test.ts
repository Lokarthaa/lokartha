import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { signDevProof } from "../proofs";
import { sampleInvoice } from "./samples";
import { signInvoiceProof, verifyInvoiceProof } from "./verify";

const key = generatePrivateKey();
const witness = privateKeyToAccount(key).address;
const NOW_S = 1_800_000_000;
const binding = {
  applicationRef: "a".repeat(32),
  applicantRef: "b".repeat(32),
};
const invoice = sampleInvoice({
  sample: "faktur_lancar",
  sellerName: "Sari",
  today: "2027-01-15",
  serial: binding.applicationRef,
});
const sign = (payload: unknown = invoice, signer = key, at = NOW_S - 60) =>
  signInvoiceProof({
    url: "http://localhost:4100/bank/api/dev-proof",
    payload,
    binding,
    timestampS: at,
    privateKey: signer,
  });
const expect_ = { ...binding, nowS: NOW_S, trustedWitnesses: [witness] };

describe("verifyInvoiceProof", () => {
  it("returns the signed invoice and the claim id", async () => {
    const proof = await sign();
    expect(await verifyInvoiceProof(proof, expect_)).toEqual({
      ok: true,
      invoice,
      claimIdentifier: proof.identifier,
    });
  });

  it.each([
    [
      "a stranger's signature",
      () => sign(invoice, generatePrivateKey()),
      {},
      "UNTRUSTED_WITNESS",
    ],
    [
      "another request",
      () => sign(),
      { applicationRef: "c".repeat(32) },
      "WRONG_APPLICATION",
    ],
    [
      "another applicant",
      () => sign(),
      { applicantRef: "c".repeat(32) },
      "WRONG_APPLICANT",
    ],
    ["an old proof", () => sign(invoice, key, NOW_S - 90_000), {}, "STALE"],
    [
      "data of the wrong shape",
      () => sign({ amount: 1 }),
      {},
      "MALFORMED_DATA",
    ],
    ["nonsense", async () => ({ hello: 1 }), {}, "MALFORMED"],
  ] as const)("refuses %s", async (_, make, change, reason) => {
    expect(
      await verifyInvoiceProof(await make(), { ...expect_, ...change }),
    ).toEqual({ ok: false, reason });
  });

  it("refuses a bank proof offered as an invoice", async () => {
    const proof = await signDevProof({
      kind: "bank",
      url: "http://localhost/bank/api/statement",
      payload: invoice,
      binding,
      timestampS: NOW_S - 60,
      privateKey: key,
    });
    expect(await verifyInvoiceProof(proof, expect_)).toEqual({
      ok: false,
      reason: "UNKNOWN_PROVIDER",
    });
  });
});
