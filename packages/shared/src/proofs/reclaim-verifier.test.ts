import { type Address, getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical";
import { generatePersona, type PersonaData } from "../personas";
import realProofFixture from "./__fixtures__/reclaim-bank-statement.json";
import { claimIdentifier, serializeClaim } from "./claim";
import {
  ReclaimProofVerifier,
  type ReclaimProviderConfig,
} from "./reclaim-verifier";
import type { SourceKind } from "./types";
import type {
  ProofExpectation,
  ProofRejectReason,
  VerifyResult,
} from "./verifier";

// ---- The real Reclaim proof (fictional demo data, redacted attestor url) ----

const REAL_ATTESTOR: Address = "0x244897572368eadf65bfbc5aec98d8e5443a9072";
const REAL_PROVIDER_HASH: Hex =
  "0x3250bbeee2f18dbffed056f967e4ed45ac42395d716169c008dc6f2ff4a3b8d4";
const REAL_URL = "https://lokartha-iota.vercel.app/bank/api/statement";
const REAL_BINDING = {
  applicationRef: "test-app-0001",
  applicantRef: "test-applicant-0001",
};
const REAL_TIMESTAMP = 1_796_004_018;

type RealProof = typeof realProofFixture;
const realProof = (): RealProof => structuredClone(realProofFixture);

/** The real proof with its signed claim fields rewritten; the signature is kept. */
function realWith(
  edit: (claimData: RealProof["claimData"]) => Partial<RealProof["claimData"]>,
): RealProof {
  const proof = realProof();
  return {
    ...proof,
    claimData: { ...proof.claimData, ...edit(proof.claimData) },
  };
}

function editJson(text: string, edit: (json: Record<string, unknown>) => void) {
  const json = JSON.parse(text) as Record<string, unknown>;
  edit(json);
  return JSON.stringify(json);
}

// ---- Configuration shared by real and synthetic proofs ----

const HASHES: Record<SourceKind, Hex> = {
  bank: REAL_PROVIDER_HASH,
  qris: `0x${"11".repeat(32)}`,
  payroll: `0x${"22".repeat(32)}`,
  ideb: `0x${"33".repeat(32)}`,
};
const URLS: Record<SourceKind, string> = {
  bank: REAL_URL,
  qris: "https://lokartha-iota.vercel.app/qris/api/settlements",
  payroll: "https://lokartha-iota.vercel.app/hr/api/slips",
  ideb: "https://lokartha-iota.vercel.app/ideb/api/report",
};
const PROVIDERS: Record<SourceKind, ReclaimProviderConfig> = {
  bank: { providerHashes: [HASHES.bank], url: URLS.bank },
  qris: { providerHashes: [HASHES.qris], url: URLS.qris },
  payroll: { providerHashes: [HASHES.payroll], url: URLS.payroll },
  ideb: { providerHashes: [HASHES.ideb], url: URLS.ideb },
};

const KEYS: Record<SourceKind, Hex> = {
  bank: generatePrivateKey(),
  qris: generatePrivateKey(),
  payroll: generatePrivateKey(),
  ideb: generatePrivateKey(),
};
const SYNTHETIC_TRUSTED: Record<SourceKind, Address[]> = {
  bank: [privateKeyToAccount(KEYS.bank).address],
  qris: [privateKeyToAccount(KEYS.qris).address],
  payroll: [privateKeyToAccount(KEYS.payroll).address],
  ideb: [privateKeyToAccount(KEYS.ideb).address],
};
const REAL_TRUSTED: Record<SourceKind, Address[]> = {
  ...SYNTHETIC_TRUSTED,
  bank: [REAL_ATTESTOR],
};

const realExpectation = (
  over: Partial<ProofExpectation> = {},
): ProofExpectation => ({
  ...REAL_BINDING,
  nowS: REAL_TIMESTAMP + 60,
  trustedWitnesses: REAL_TRUSTED,
  ...over,
});

const verifier = new ReclaimProofVerifier({ providers: PROVIDERS });
const verifyReal = (
  proof: unknown,
  exp = realExpectation(),
  v = verifier,
): Promise<VerifyResult> => v.verify(proof, exp);

const otherAddress = privateKeyToAccount(generatePrivateKey()).address;

// ---- Real proof: acceptance ----

describe("ReclaimProofVerifier with a real Reclaim proof", () => {
  it("accepts the real bank statement proof", async () => {
    const result = await verifyReal(realProof());
    expect(result).toMatchObject({
      ok: true,
      claimIdentifier: realProofFixture.identifier,
      month: null,
      witness: getAddress(REAL_ATTESTOR),
      timestampS: REAL_TIMESTAMP,
    });
    if (!result.ok) throw new Error("unreachable");
    expect(result.source.kind).toBe("bank");
    if (result.source.kind !== "bank") throw new Error("unreachable");
    expect(result.source.data.transactions).toHaveLength(467);
    expect(result.accountFingerprint).toBe(
      result.source.data.accountFingerprint,
    );
    expect(result.accountFingerprint).not.toBeNull();
  });

  it("does not require the claimant owner key to be the signer", () => {
    expect(realProofFixture.claimData.owner.toLowerCase()).not.toBe(
      REAL_ATTESTOR,
    );
  });

  it("matches the configured provider hash case-insensitively", async () => {
    const upper = new ReclaimProofVerifier({
      providers: {
        bank: {
          providerHashes: [`0x${REAL_PROVIDER_HASH.slice(2).toUpperCase()}`],
          url: REAL_URL,
        },
      },
    });
    expect(
      await verifyReal(realProof(), realExpectation(), upper),
    ).toMatchObject({ ok: true });
  });

  it("matches the trusted witness case-insensitively", async () => {
    const result = await verifyReal(
      realProof(),
      realExpectation({
        trustedWitnesses: {
          ...REAL_TRUSTED,
          bank: [REAL_ATTESTOR.toUpperCase().replace("0X", "0x") as Address],
        },
      }),
    );
    expect(result).toMatchObject({ ok: true });
  });
});

// ---- Real proof: rejections, one per check, in check order ----

describe("ReclaimProofVerifier rejections on the real proof", () => {
  const trustNobody = (): ProofExpectation =>
    realExpectation({
      trustedWitnesses: { ...REAL_TRUSTED, bank: [otherAddress] },
    });
  const cases: [
    string,
    () => [unknown, ProofExpectation?, ReclaimProofVerifier?],
    ProofRejectReason,
  ][] = [
    ["null", () => [null], "MALFORMED"],
    ["a string", () => ["proof"], "MALFORMED"],
    ["an empty object", () => [{}], "MALFORMED"],
    [
      "missing claimData",
      () => {
        const { claimData: _omit, ...rest } = realProof();
        return [rest];
      },
      "MALFORMED",
    ],
    [
      "two signatures",
      () => {
        const proof = realProof();
        return [
          { ...proof, signatures: [...proof.signatures, ...proof.signatures] },
        ];
      },
      "MALFORMED",
    ],
    ["no signatures", () => [{ ...realProof(), signatures: [] }], "MALFORMED"],
    [
      "two witnesses",
      () => {
        const proof = realProof();
        return [
          { ...proof, witnesses: [...proof.witnesses, ...proof.witnesses] },
        ];
      },
      "MALFORMED",
    ],
    [
      "a signature that is not hex",
      () => [{ ...realProof(), signatures: ["0xnothex"] }],
      "MALFORMED",
    ],
    ["a zero epoch", () => [realWith(() => ({ epoch: 0 }))], "MALFORMED"],
    [
      "a fractional epoch",
      () => [realWith(() => ({ epoch: 1.5 }))],
      "MALFORMED",
    ],
    [
      "parameters that are not json",
      () => [realWith(() => ({ parameters: "not json" }))],
      "MALFORMED",
    ],
    [
      "a context that is not json",
      () => [realWith(() => ({ context: "not json" }))],
      "MALFORMED",
    ],
    [
      "a context without providerHash",
      () => [
        realWith((c) => ({
          context: editJson(c.context, (j) => {
            delete j.providerHash;
          }),
        })),
      ],
      "MALFORMED",
    ],
    [
      "a context without applicationRef",
      () => [
        realWith((c) => ({
          context: editJson(c.context, (j) => {
            delete j.applicationRef;
          }),
        })),
      ],
      "MALFORMED",
    ],
    [
      "a context without applicantRef",
      () => [
        realWith((c) => ({
          context: editJson(c.context, (j) => {
            delete j.applicantRef;
          }),
        })),
      ],
      "MALFORMED",
    ],
    [
      "a context without extractedParameters.data",
      () => [
        realWith((c) => ({
          context: editJson(c.context, (j) => {
            j.extractedParameters = {};
          }),
        })),
      ],
      "MALFORMED",
    ],
    [
      "two month parameters",
      () => [
        realWith((c) => ({
          parameters: editJson(c.parameters, (j) => {
            j.url = `${REAL_URL}?month=2026-10&month=2026-10`;
          }),
        })),
      ],
      "MALFORMED",
    ],
    [
      "a provider hash that is not configured",
      () => [
        realProof(),
        realExpectation(),
        new ReclaimProofVerifier({
          providers: { bank: { providerHashes: [HASHES.qris], url: REAL_URL } },
        }),
      ],
      "UNKNOWN_PROVIDER",
    ],
    [
      "no configured providers",
      () => [
        realProof(),
        realExpectation(),
        new ReclaimProofVerifier({ providers: {} }),
      ],
      "UNKNOWN_PROVIDER",
    ],
    [
      "a proved url on another host",
      () => [
        realProof(),
        realExpectation(),
        new ReclaimProofVerifier({
          providers: {
            bank: {
              providerHashes: [HASHES.bank],
              url: "https://evil.example/bank/api/statement",
            },
          },
        }),
      ],
      "UNKNOWN_PROVIDER",
    ],
    [
      "a proved url on another path",
      () => [
        realProof(),
        realExpectation(),
        new ReclaimProofVerifier({
          providers: {
            bank: {
              providerHashes: [HASHES.bank],
              url: "https://lokartha-iota.vercel.app/bank/api/other",
            },
          },
        }),
      ],
      "UNKNOWN_PROVIDER",
    ],
    [
      "a provider hash configured for another kind than the url",
      () => [
        realProof(),
        realExpectation(),
        new ReclaimProofVerifier({
          providers: {
            bank: { providerHashes: [HASHES.qris], url: URLS.bank },
            qris: { providerHashes: [HASHES.bank], url: URLS.qris },
          },
        }),
      ],
      "UNKNOWN_PROVIDER",
    ],
    [
      "tampered extractedParameterValues.data",
      () => {
        const proof = realProof();
        return [
          {
            ...proof,
            extractedParameterValues: {
              data: `${proof.extractedParameterValues.data} `,
            },
          },
        ];
      },
      "IDENTIFIER_MISMATCH",
    ],
    [
      "tampered parameters",
      () => [
        realWith((c) => ({
          parameters: editJson(c.parameters, (j) => {
            j.method = "POST";
          }),
        })),
      ],
      "IDENTIFIER_MISMATCH",
    ],
    [
      "tampered context",
      () => [
        realWith((c) => ({
          context: editJson(c.context, (j) => {
            j.reclaimSessionId = "tampered";
          }),
        })),
      ],
      "IDENTIFIER_MISMATCH",
    ],
    [
      "a different top-level identifier",
      () => [{ ...realProof(), identifier: `0x${"ab".repeat(32)}` }],
      "IDENTIFIER_MISMATCH",
    ],
    [
      "a different claimData identifier",
      () => [realWith(() => ({ identifier: `0x${"ab".repeat(32)}` as Hex }))],
      "IDENTIFIER_MISMATCH",
    ],
    [
      "a swapped witness id",
      () => {
        const proof = realProof();
        return [
          {
            ...proof,
            witnesses: [{ ...proof.witnesses[0], id: otherAddress }],
          },
        ];
      },
      "BAD_SIGNATURE",
    ],
    [
      "a tampered timestamp",
      () => [realWith((c) => ({ timestampS: c.timestampS + 1 }))],
      "BAD_SIGNATURE",
    ],
    [
      "a tampered owner",
      () => [realWith(() => ({ owner: otherAddress }))],
      "BAD_SIGNATURE",
    ],
    [
      "a signature that does not recover",
      () => [{ ...realProof(), signatures: [`0x${"00".repeat(65)}`] }],
      "BAD_SIGNATURE",
    ],
    [
      "an attestor that is not trusted",
      () => [realProof(), trustNobody()],
      "UNTRUSTED_WITNESS",
    ],
    [
      "no trusted witnesses for the kind",
      () => [
        realProof(),
        realExpectation({ trustedWitnesses: { ...REAL_TRUSTED, bank: [] } }),
      ],
      "UNTRUSTED_WITNESS",
    ],
    [
      "a wrong application",
      () => [
        realProof(),
        realExpectation({ applicationRef: "other-app-0001" }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a month that was not expected",
      () => [realProof(), realExpectation({ month: "2026-10" })],
      "WRONG_APPLICATION",
    ],
    [
      "a wrong applicant",
      () => [realProof(), realExpectation({ applicantRef: "other-user-0001" })],
      "WRONG_APPLICANT",
    ],
    [
      "a stale proof",
      () => [realProof(), realExpectation({ nowS: REAL_TIMESTAMP + 86_401 })],
      "STALE",
    ],
    [
      "a future proof",
      () => [realProof(), realExpectation({ nowS: REAL_TIMESTAMP - 301 })],
      "FUTURE_TIMESTAMP",
    ],
  ];

  it.each(cases)("rejects %s", async (_name, build, reason) => {
    const [proof, exp, v] = build();
    expect(await verifyReal(proof, exp, v)).toEqual({ ok: false, reason });
  });

  it("accepts a proof exactly at the age limit", async () => {
    const result = await verifyReal(
      realProof(),
      realExpectation({ nowS: REAL_TIMESTAMP + 86_400 }),
    );
    expect(result.ok).toBe(true);
  });

  it("accepts a proof exactly at the future skew limit", async () => {
    const result = await verifyReal(
      realProof(),
      realExpectation({ nowS: REAL_TIMESTAMP - 300 }),
    );
    expect(result.ok).toBe(true);
  });
});

// ---- Synthetic Reclaim-shaped proofs signed with generated keys ----

const TIMESTAMP = 1_800_000_000;
const NOW = TIMESTAMP + 60;
const binding = {
  applicationRef: "app_12345678",
  applicantRef: "user-abcdefgh",
};
const claimantKey = generatePrivateKey();

const lancar = generatePersona("warung_qris_lancar");
const bergaji = generatePersona("pekerja_informal_bergaji");

function payloadOf(kind: SourceKind, persona: PersonaData): unknown {
  switch (kind) {
    case "bank":
      return persona.statement;
    case "qris":
      return persona.qris;
    case "payroll":
      return persona.payroll;
    case "ideb":
      return persona.ideb;
  }
}

/** A Reclaim-shaped proof: provider "http", refs and provider hash in the context. */
async function reclaimProofFor(
  kind: SourceKind,
  payload: unknown,
  over: { url?: string; timestampS?: number; privateKey?: Hex } = {},
) {
  const witness = privateKeyToAccount(over.privateKey ?? KEYS[kind]);
  const owner = privateKeyToAccount(claimantKey).address;
  const timestampS = over.timestampS ?? TIMESTAMP;
  const data = canonicalJson(payload);
  const parameters = canonicalJson({
    url: over.url ?? URLS[kind],
    method: "GET",
  });
  const context = canonicalJson({
    ...binding,
    extractedParameters: { data },
    providerHash: HASHES[kind],
    reclaimSessionId: "session-1",
  });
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

const expectation = (
  over: Partial<ProofExpectation> = {},
): ProofExpectation => ({
  ...binding,
  nowS: NOW,
  trustedWitnesses: SYNTHETIC_TRUSTED,
  ...over,
});
const verify = (proof: unknown, exp = expectation()): Promise<VerifyResult> =>
  verifier.verify(proof, exp);

function bankMonth(month: string): unknown {
  return {
    ...lancar.statement,
    periodStart: `${month}-01`,
    periodEnd: `${month}-31`,
    transactions: lancar.statement.transactions.filter((tx) =>
      tx.date.startsWith(month),
    ),
  };
}

function trimmedBank(days: number): unknown {
  const end = lancar.statement.periodEnd;
  const start = new Date(
    Date.parse(`${end}T00:00:00Z`) - (days - 1) * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  return {
    ...lancar.statement,
    periodStart: start,
    periodEnd: end,
    transactions: lancar.statement.transactions.filter(
      (tx) => tx.date >= start,
    ),
  };
}

describe("ReclaimProofVerifier with synthetic Reclaim-shaped proofs", () => {
  const KINDS: readonly SourceKind[] = ["bank", "qris", "payroll", "ideb"];

  it.each(KINDS)("accepts a %s proof", async (kind) => {
    const persona = kind === "payroll" ? bergaji : lancar;
    const result = await verify(
      await reclaimProofFor(kind, payloadOf(kind, persona)),
    );
    expect(result).toMatchObject({
      ok: true,
      month: null,
      timestampS: TIMESTAMP,
      witness: privateKeyToAccount(KEYS[kind]).address,
    });
    if (result.ok) expect(result.source.kind).toBe(kind);
  });

  it("accepts a per-month bank proof for the expected month", async () => {
    const result = await verify(
      await reclaimProofFor("bank", bankMonth("2026-10"), {
        url: `${URLS.bank}?month=2026-10`,
      }),
      expectation({ month: "2026-10" }),
    );
    expect(result).toMatchObject({ ok: true, month: "2026-10" });
  });

  it("accepts a per-month QRIS proof for the expected month", async () => {
    const settlements = (lancar.qris?.settlements ?? []).filter((s) =>
      s.date.startsWith("2026-10"),
    );
    const result = await verify(
      await reclaimProofFor(
        "qris",
        { ...lancar.qris, settlements },
        { url: `${URLS.qris}?month=2026-10` },
      ),
      expectation({ month: "2026-10" }),
    );
    expect(result).toMatchObject({ ok: true, month: "2026-10" });
  });

  it("reports the bank account fingerprint and none for other kinds", async () => {
    const bank = await verify(await reclaimProofFor("bank", lancar.statement));
    const qris = await verify(await reclaimProofFor("qris", lancar.qris));
    expect(bank).toMatchObject({
      accountFingerprint: lancar.statement.accountFingerprint,
    });
    expect(qris).toMatchObject({ accountFingerprint: null });
  });

  const cases: [
    string,
    () => Promise<[unknown, ProofExpectation?]>,
    ProofRejectReason,
  ][] = [
    [
      "a per-month proof used for another month",
      async () => [
        await reclaimProofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-10`,
        }),
        expectation({ month: "2026-09" }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a per-month proof where no month is expected",
      async () => [
        await reclaimProofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-10`,
        }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a malformed expected month",
      async () => [
        await reclaimProofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-1`,
        }),
        expectation({ month: "2026-1" }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a month on a payroll url",
      async () => [
        await reclaimProofFor("payroll", bergaji.payroll, {
          url: `${URLS.payroll}?month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED",
    ],
    [
      "two month parameters",
      async () => [
        await reclaimProofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-10&month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED",
    ],
    [
      "a per-month proof with a transaction outside the month",
      async () => [
        await reclaimProofFor("bank", lancar.statement, {
          url: `${URLS.bank}?month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED_DATA",
    ],
    [
      "a per-month QRIS proof with a settlement outside the month",
      async () => [
        await reclaimProofFor("qris", lancar.qris, {
          url: `${URLS.qris}?month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED_DATA",
    ],
    [
      "a payload that is not a bank statement",
      async () => [await reclaimProofFor("bank", { nope: true })],
      "MALFORMED_DATA",
    ],
    [
      "a bank statement shorter than 90 days",
      async () => [await reclaimProofFor("bank", trimmedBank(30))],
      "INCOMPLETE",
    ],
    [
      "a QRIS proof without settlements",
      async () => [
        await reclaimProofFor("qris", { ...lancar.qris, settlements: [] }),
      ],
      "INCOMPLETE",
    ],
    [
      "a payroll proof with too few slips",
      async () => [
        await reclaimProofFor("payroll", {
          ...bergaji.payroll,
          slips: (bergaji.payroll?.slips ?? []).slice(0, 2),
        }),
      ],
      "INCOMPLETE",
    ],
    [
      "a witness key that is not trusted",
      async () => [
        await reclaimProofFor("bank", lancar.statement, {
          privateKey: generatePrivateKey(),
        }),
      ],
      "UNTRUSTED_WITNESS",
    ],
    [
      "a stale proof",
      async () => [
        await reclaimProofFor("bank", lancar.statement),
        expectation({ nowS: TIMESTAMP + 86_401 }),
      ],
      "STALE",
    ],
    [
      "a future proof",
      async () => [
        await reclaimProofFor("bank", lancar.statement),
        expectation({ nowS: TIMESTAMP - 301 }),
      ],
      "FUTURE_TIMESTAMP",
    ],
    [
      "a wrong applicant",
      async () => [
        await reclaimProofFor("bank", lancar.statement),
        expectation({ applicantRef: "someone-else-1" }),
      ],
      "WRONG_APPLICANT",
    ],
  ];

  it.each(cases)("rejects %s", async (_name, build, reason) => {
    const [proof, exp] = await build();
    expect(await verify(proof, exp)).toEqual({ ok: false, reason });
  });
});
