import { type Hex, recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical";
import {
  buildContext,
  claimIdentifier,
  serializeClaim,
  signDevProof,
} from "./claim";
import { BindingRef, DevProofSchema, PROVIDERS } from "./types";

const PRIVATE_KEY: Hex =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const SIGNER = privateKeyToAccount(PRIVATE_KEY).address;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const binding = {
  applicationRef: "app_12345678",
  applicantRef: "user-abcdefgh",
};
const payload = { b: 2, a: [1, 2, 3], note: "Rp 1.000" };
const url = "http://localhost:3100/bank/api/statement";

const sign = (): ReturnType<typeof signDevProof> =>
  signDevProof({
    kind: "bank",
    url,
    payload,
    binding,
    timestampS: 1_800_000_000,
    privateKey: PRIVATE_KEY,
  });

describe("signDevProof", () => {
  it("produces a proof that parses with DevProofSchema", async () => {
    const proof = await sign();
    expect(DevProofSchema.safeParse(proof).success).toBe(true);
  });

  it("derives the identifier from provider, parameters and context", async () => {
    const proof = await sign();
    const { provider, parameters, context, identifier } = proof.claimData;
    expect(provider).toBe(PROVIDERS.bank);
    expect(parameters).toBe(canonicalJson({ url, method: "GET" }));
    expect(identifier).toBe(claimIdentifier(provider, parameters, context));
    expect(proof.identifier).toBe(identifier);
  });

  it("signs the serialized claim with the witness key", async () => {
    const proof = await sign();
    const { claimData } = proof;
    const recovered = await recoverMessageAddress({
      message: serializeClaim({
        identifier: claimData.identifier,
        owner: claimData.owner,
        timestampS: claimData.timestampS,
        epoch: claimData.epoch,
      }),
      signature: proof.signatures[0] as Hex,
    });
    expect(recovered).toBe(SIGNER);
    expect(claimData.owner).toBe(SIGNER);
    expect(claimData.epoch).toBe(1);
    expect(proof.witnesses).toStrictEqual([{ id: SIGNER, url: "dev" }]);
  });

  it("mirrors the payload from the signed context", async () => {
    const proof = await sign();
    const context = JSON.parse(proof.claimData.context);
    expect(proof.extractedParameterValues.data).toBe(
      context.extractedParameters.data,
    );
    expect(proof.extractedParameterValues.data).toBe(canonicalJson(payload));
  });

  it("is deterministic", async () => {
    expect(JSON.stringify(await sign())).toBe(JSON.stringify(await sign()));
  });

  it("works with a freshly generated key", async () => {
    const privateKey = generatePrivateKey();
    const proof = await signDevProof({
      kind: "ideb",
      url,
      payload,
      binding,
      timestampS: 1_800_000_000,
      privateKey,
    });
    expect(proof.claimData.owner).toBe(privateKeyToAccount(privateKey).address);
    expect(proof.claimData.provider).toBe("lokartha-dev/ideb-report");
  });
});

describe("buildContext", () => {
  it("binds application, applicant and payload", () => {
    const context = JSON.parse(buildContext(binding, payload));
    expect(context.contextAddress).toBe(ZERO_ADDRESS);
    expect(JSON.parse(context.contextMessage)).toStrictEqual(binding);
    expect(context.extractedParameters.data).toBe(canonicalJson(payload));
  });
});

describe("serializeClaim", () => {
  it("joins the fields with newlines in lowercase", () => {
    const identifier: Hex = `0x${"AB".repeat(32)}`;
    const owner = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
    expect(
      serializeClaim({
        identifier,
        owner,
        timestampS: 1_800_000_000,
        epoch: 1,
      }),
    ).toBe(
      `${identifier.toLowerCase()}\n${owner.toLowerCase()}\n1800000000\n1`,
    );
  });
});

describe("PROVIDERS", () => {
  it("names the four dev providers", () => {
    expect(PROVIDERS).toStrictEqual({
      bank: "lokartha-dev/bank-statement",
      qris: "lokartha-dev/qris-settlements",
      payroll: "lokartha-dev/payroll-slips",
      ideb: "lokartha-dev/ideb-report",
    });
  });
});

describe("BindingRef", () => {
  it.each(["short", "has space here", "x".repeat(65), "bad/char_12345"])(
    "rejects %j",
    (value) => {
      expect(BindingRef.safeParse(value).success).toBe(false);
    },
  );

  it.each(["app_12345678", "a-B_c-D_".padEnd(64, "z")])(
    "accepts %j",
    (value) => {
      expect(BindingRef.safeParse(value).success).toBe(true);
    },
  );
});

describe("DevProofSchema", () => {
  it("rejects a proof with no signature", async () => {
    const proof = await sign();
    expect(DevProofSchema.safeParse({ ...proof, signatures: [] }).success).toBe(
      false,
    );
  });

  it("rejects a malformed identifier", async () => {
    const proof = await sign();
    expect(
      DevProofSchema.safeParse({ ...proof, identifier: "0x1234" }).success,
    ).toBe(false);
  });

  it("rejects a non-hex signature", async () => {
    const proof = await sign();
    expect(
      DevProofSchema.safeParse({
        ...proof,
        signatures: [`0x${"zz".repeat(65)}`],
      }).success,
    ).toBe(false);
  });

  it("rejects a fractional timestamp", async () => {
    const proof = await sign();
    expect(
      DevProofSchema.safeParse({
        ...proof,
        claimData: { ...proof.claimData, timestampS: 1_800_000_000.5 },
      }).success,
    ).toBe(false);
  });

  it("rejects a claimData with a missing field", async () => {
    const proof = await sign();
    const { context: _omit, ...claimData } = proof.claimData;
    expect(DevProofSchema.safeParse({ ...proof, claimData }).success).toBe(
      false,
    );
  });

  it("rejects extra keys at every level", async () => {
    const proof = await sign();
    const [witness] = proof.witnesses;
    expect(DevProofSchema.safeParse({ ...proof, extra: 1 }).success).toBe(
      false,
    );
    expect(
      DevProofSchema.safeParse({
        ...proof,
        claimData: { ...proof.claimData, extra: 1 },
      }).success,
    ).toBe(false);
    expect(
      DevProofSchema.safeParse({
        ...proof,
        witnesses: [{ ...witness, extra: 1 }],
      }).success,
    ).toBe(false);
  });

  it("requires exactly one signature and one witness", async () => {
    const proof = await sign();
    expect(
      DevProofSchema.safeParse({
        ...proof,
        signatures: [...proof.signatures, ...proof.signatures],
      }).success,
    ).toBe(false);
    expect(
      DevProofSchema.safeParse({
        ...proof,
        witnesses: [...proof.witnesses, ...proof.witnesses],
      }).success,
    ).toBe(false);
    expect(DevProofSchema.safeParse({ ...proof, witnesses: [] }).success).toBe(
      false,
    );
  });

  it("only accepts epoch 1", async () => {
    const proof = await sign();
    expect(
      DevProofSchema.safeParse({
        ...proof,
        claimData: { ...proof.claimData, epoch: 2 },
      }).success,
    ).toBe(false);
  });
});
