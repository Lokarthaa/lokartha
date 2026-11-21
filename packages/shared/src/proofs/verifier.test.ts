import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical";
import { generatePersona, type PersonaData } from "../personas";
import { buildContext, claimIdentifier, signDevProof } from "./claim";
import type { DevProof, SourceKind } from "./types";
import {
  DevProofVerifier,
  type ProofExpectation,
  type ProofRejectReason,
  type VerifyResult,
} from "./verifier";

const KINDS: readonly SourceKind[] = ["bank", "qris", "payroll", "ideb"];
const KEYS: Record<SourceKind, Hex> = {
  bank: generatePrivateKey(),
  qris: generatePrivateKey(),
  payroll: generatePrivateKey(),
  ideb: generatePrivateKey(),
};
const TRUSTED: Record<SourceKind, Address[]> = {
  bank: [privateKeyToAccount(KEYS.bank).address],
  qris: [privateKeyToAccount(KEYS.qris).address],
  payroll: [privateKeyToAccount(KEYS.payroll).address],
  ideb: [privateKeyToAccount(KEYS.ideb).address],
};

const binding = {
  applicationRef: "app_12345678",
  applicantRef: "user-abcdefgh",
};
const TIMESTAMP = 1_800_000_000;
const NOW = TIMESTAMP + 60;
const URLS: Record<SourceKind, string> = {
  bank: "http://localhost:3100/bank/api/statement",
  qris: "http://localhost:3100/qris/api/settlements",
  payroll: "http://localhost:3100/hr/api/slips",
  ideb: "http://localhost:3100/ideb/api/report",
};

const lancar = generatePersona("warung_qris_lancar");
const celah = generatePersona("warung_celah_10_hari");
const bergaji = generatePersona("pekerja_informal_bergaji");
const kol3 = generatePersona("warung_kol3_arus_kas_bagus");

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

const expectation = (
  over: Partial<ProofExpectation> = {},
): ProofExpectation => ({
  ...binding,
  nowS: NOW,
  maxAgeS: 86_400,
  trustedWitnesses: TRUSTED,
  ...over,
});

async function proofFor(
  kind: SourceKind,
  payload: unknown,
  over: {
    url?: string;
    timestampS?: number;
    privateKey?: Hex;
    binding?: typeof binding;
  } = {},
): Promise<DevProof> {
  return signDevProof({
    kind,
    url: over.url ?? URLS[kind],
    payload,
    binding: over.binding ?? binding,
    timestampS: over.timestampS ?? TIMESTAMP,
    privateKey: over.privateKey ?? KEYS[kind],
  });
}

const bankProof = (
  over: Parameters<typeof proofFor>[2] = {},
): Promise<DevProof> => proofFor("bank", lancar.statement, over);

/** Replace the signed payload and recompute the identifiers, keeping the signature. */
function withPayload(proof: DevProof, payload: unknown): DevProof {
  const context = buildContext(binding, payload);
  const identifier = claimIdentifier(
    proof.claimData.provider,
    proof.claimData.parameters,
    context,
  );
  return {
    ...proof,
    identifier,
    claimData: { ...proof.claimData, context, identifier },
    extractedParameterValues: { data: canonicalJson(payload) },
  };
}

const verifier = new DevProofVerifier();
const verify = (proof: unknown, exp = expectation()): Promise<VerifyResult> =>
  verifier.verify(proof, exp);

function bankMonth(month: string): unknown {
  const transactions = lancar.statement.transactions.filter((tx) =>
    tx.date.startsWith(month),
  );
  return {
    ...lancar.statement,
    periodStart: `${month}-01`,
    periodEnd: `${month}-31`,
    transactions,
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

const wrongAddress = privateKeyToAccount(generatePrivateKey()).address;

describe("DevProofVerifier rejections", () => {
  const cases: [
    string,
    () => Promise<[unknown, ProofExpectation?]>,
    ProofRejectReason,
  ][] = [
    ["null", async () => [null], "MALFORMED"],
    ["a string", async () => ["proof"], "MALFORMED"],
    ["an empty object", async () => [{}], "MALFORMED"],
    [
      "missing claimData",
      async () => {
        const { claimData: _omit, ...rest } = await bankProof();
        return [rest];
      },
      "MALFORMED",
    ],
    [
      "an extra top-level key",
      async () => [{ ...(await bankProof()), extra: 1 }],
      "MALFORMED",
    ],
    [
      "an extra claimData key",
      async () => {
        const proof = await bankProof();
        return [{ ...proof, claimData: { ...proof.claimData, extra: 1 } }];
      },
      "MALFORMED",
    ],
    [
      "two signatures",
      async () => {
        const proof = await bankProof();
        return [
          { ...proof, signatures: [...proof.signatures, ...proof.signatures] },
        ];
      },
      "MALFORMED",
    ],
    [
      "an epoch other than 1",
      async () => {
        const proof = await bankProof();
        return [{ ...proof, claimData: { ...proof.claimData, epoch: 2 } }];
      },
      "MALFORMED",
    ],
    [
      "a context that is not JSON",
      async () => {
        const proof = await bankProof();
        return [
          { ...proof, claimData: { ...proof.claimData, context: "not json" } },
        ];
      },
      "MALFORMED",
    ],
    [
      "a context without the binding message",
      async () => {
        const proof = await bankProof();
        return [
          {
            ...proof,
            claimData: { ...proof.claimData, context: canonicalJson({ a: 1 }) },
          },
        ];
      },
      "MALFORMED",
    ],
    [
      "parameters without a url",
      async () => {
        const proof = await bankProof();
        return [
          { ...proof, claimData: { ...proof.claimData, parameters: "{}" } },
        ];
      },
      "MALFORMED",
    ],
    [
      "an unknown provider",
      async () => {
        const proof = await bankProof();
        return [
          { ...proof, claimData: { ...proof.claimData, provider: "evil/x" } },
        ];
      },
      "UNKNOWN_PROVIDER",
    ],
    [
      "a mirrored amount changed by one",
      async () => {
        const proof = await bankProof();
        const changed = {
          ...lancar.statement,
          transactions: lancar.statement.transactions.map((tx, i) =>
            i === 0 ? { ...tx, amount: tx.amount + 1 } : tx,
          ),
        };
        return [
          {
            ...proof,
            extractedParameterValues: { data: canonicalJson(changed) },
          },
        ];
      },
      "IDENTIFIER_MISMATCH",
    ],
    [
      "a different top-level identifier",
      async () => {
        const proof = await bankProof();
        return [{ ...proof, identifier: `0x${"11".repeat(32)}` }];
      },
      "IDENTIFIER_MISMATCH",
    ],
    [
      "a different claimData identifier",
      async () => {
        const proof = await bankProof();
        return [
          {
            ...proof,
            claimData: {
              ...proof.claimData,
              identifier: `0x${"11".repeat(32)}`,
            },
          },
        ];
      },
      "IDENTIFIER_MISMATCH",
    ],
    [
      "edited context data with a recomputed identifier and the old signature",
      async () => {
        const proof = await bankProof();
        const edited = {
          ...lancar.statement,
          transactions: lancar.statement.transactions.map((tx, i) =>
            i === 0 ? { ...tx, amount: tx.amount + 1 } : tx,
          ),
        };
        return [withPayload(proof, edited)];
      },
      "BAD_SIGNATURE",
    ],
    [
      "a signature that does not recover to an address",
      async () => {
        const proof = await bankProof();
        return [{ ...proof, signatures: [`0x${"00".repeat(65)}`] }];
      },
      "BAD_SIGNATURE",
    ],
    [
      "a signer that differs from the owner",
      async () => {
        const proof = await bankProof({ privateKey: KEYS.qris });
        return [
          {
            ...proof,
            claimData: {
              ...proof.claimData,
              owner: TRUSTED.bank[0] as Address,
            },
          },
        ];
      },
      "BAD_SIGNATURE",
    ],
    [
      "a witness id that differs from the signer",
      async () => {
        const proof = await bankProof();
        return [{ ...proof, witnesses: [{ id: wrongAddress, url: "dev" }] }];
      },
      "BAD_SIGNATURE",
    ],
    [
      "signed by the QRIS key under the bank provider",
      async () => [await bankProof({ privateKey: KEYS.qris })],
      "UNTRUSTED_WITNESS",
    ],
    [
      "a valid signer missing from an empty trust list",
      async () => [
        await bankProof(),
        expectation({ trustedWitnesses: { ...TRUSTED, bank: [] } }),
      ],
      "UNTRUSTED_WITNESS",
    ],
    [
      "a different applicationRef",
      async () => [
        await bankProof(),
        expectation({ applicationRef: "app_87654321" }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "an expected applicationRef that is not a valid ref",
      async () => [await bankProof(), expectation({ applicationRef: "x" })],
      "WRONG_APPLICATION",
    ],
    [
      "a proof bound to another application",
      async () => [
        await bankProof({
          binding: { ...binding, applicationRef: "app_87654321" },
        }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a per-month proof used for another month",
      async () => [
        await proofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-10`,
        }),
        expectation({ month: "2026-09" }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a full-statement proof where a month is expected",
      async () => [await bankProof(), expectation({ month: "2026-10" })],
      "WRONG_APPLICATION",
    ],
    [
      "a per-month proof where no month is expected",
      async () => [
        await proofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-10`,
        }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a different applicantRef",
      async () => [
        await bankProof(),
        expectation({ applicantRef: "user-zyxwvuts" }),
      ],
      "WRONG_APPLICANT",
    ],
    [
      "an expected applicantRef that is not a valid ref",
      async () => [await bankProof(), expectation({ applicantRef: "no" })],
      "WRONG_APPLICANT",
    ],
    [
      "a proof one second past the maximum age",
      async () => [
        await bankProof(),
        expectation({ nowS: TIMESTAMP + 86_401 }),
      ],
      "STALE",
    ],
    [
      "a proof past a custom maximum age",
      async () => [
        await bankProof(),
        expectation({ nowS: TIMESTAMP + 101, maxAgeS: 100 }),
      ],
      "STALE",
    ],
    [
      "a timestamp 301 seconds ahead",
      async () => [await bankProof({ timestampS: NOW + 301 })],
      "FUTURE_TIMESTAMP",
    ],
    [
      "a bank payload without transactions",
      async () => {
        const { transactions: _omit, ...rest } = lancar.statement;
        return [await proofFor("bank", rest)];
      },
      "MALFORMED_DATA",
    ],
    [
      "a payload that is not an object",
      async () => [await proofFor("bank", [1, 2, 3])],
      "MALFORMED_DATA",
    ],
    [
      "a per-month proof with a transaction outside the month",
      async () => {
        const payload = {
          ...(bankMonth("2026-10") as typeof lancar.statement),
          periodStart: "2026-09-01",
        };
        return [
          await proofFor("bank", payload, {
            url: `${URLS.bank}?month=2026-10`,
          }),
          expectation({ month: "2026-10" }),
        ];
      },
      "MALFORMED_DATA",
    ],
    [
      "a per-month QRIS proof with a settlement outside the month",
      async () => [
        await proofFor("qris", lancar.qris, {
          url: `${URLS.qris}?month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED_DATA",
    ],
    [
      "a bank statement trimmed to 60 days",
      async () => [await proofFor("bank", trimmedBank(60))],
      "INCOMPLETE",
    ],
    [
      "a bank statement of 89 days",
      async () => [await proofFor("bank", trimmedBank(89))],
      "INCOMPLETE",
    ],
    [
      "payroll with two slips",
      async () => [
        await proofFor("payroll", {
          ...bergaji.payroll,
          slips: bergaji.payroll?.slips.slice(0, 2),
        }),
      ],
      "INCOMPLETE",
    ],
    [
      "QRIS with no settlements",
      async () => [await proofFor("qris", { ...lancar.qris, settlements: [] })],
      "INCOMPLETE",
    ],
    [
      "wrong application and stale together",
      async () => [
        await bankProof(),
        expectation({
          applicationRef: "app_87654321",
          nowS: TIMESTAMP + 90_000,
        }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "wrong signer and wrong application together",
      async () => [
        await bankProof({ privateKey: KEYS.qris }),
        expectation({ applicationRef: "app_87654321" }),
      ],
      "UNTRUSTED_WITNESS",
    ],
    [
      "a changed mirror and a bad signature together",
      async () => {
        const proof = await bankProof();
        return [
          {
            ...proof,
            signatures: [`0x${"00".repeat(65)}`],
            extractedParameterValues: { data: canonicalJson({}) },
          },
        ];
      },
      "IDENTIFIER_MISMATCH",
    ],
    [
      "a wrong application and a wrong applicant together",
      async () => [
        await bankProof(),
        expectation({
          applicationRef: "app_87654321",
          applicantRef: "user-zyxwvuts",
        }),
      ],
      "WRONG_APPLICATION",
    ],
    [
      "a wrong applicant and a stale proof together",
      async () => [
        await bankProof(),
        expectation({
          applicantRef: "user-zyxwvuts",
          nowS: TIMESTAMP + 90_000,
        }),
      ],
      "WRONG_APPLICANT",
    ],
    [
      "a bad signature and an untrusted witness together",
      async () => [
        { ...(await bankProof()), signatures: [`0x${"00".repeat(65)}`] },
        expectation({ trustedWitnesses: { ...TRUSTED, bank: [] } }),
      ],
      "BAD_SIGNATURE",
    ],
    ...[
      ["r = 0", `0x${"00".repeat(32)}${"00".repeat(31)}01${"1b"}`],
      ["all 0xff", `0x${"ff".repeat(65)}`],
      ["s out of range", `0x${"00".repeat(31)}01${"ff".repeat(32)}1b`],
      ["a bad v", `0x${"00".repeat(31)}01${"00".repeat(31)}0105`],
    ].map(
      ([name, signature]): [
        string,
        () => Promise<[unknown, ProofExpectation?]>,
        ProofRejectReason,
      ] => [
        `an invalid-point signature (${name})`,
        async () => [{ ...(await bankProof()), signatures: [signature] }],
        "BAD_SIGNATURE",
      ],
    ),
    [
      "a url with two month parameters",
      async () => [
        await proofFor("bank", bankMonth("2026-10"), {
          url: `${URLS.bank}?month=2026-10&month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED",
    ],
    [
      "a month on a payroll url",
      async () => [
        await proofFor("payroll", bergaji.payroll, {
          url: `${URLS.payroll}?month=2026-10`,
        }),
        expectation({ month: "2026-10" }),
      ],
      "MALFORMED",
    ],
    [
      "a month on an iDeb url",
      async () => [
        await proofFor("ideb", kol3.ideb, {
          url: `${URLS.ideb}?month=2026-10`,
        }),
      ],
      "MALFORMED",
    ],
    [
      "an empty trustedWitnesses record",
      async () => [
        await bankProof(),
        expectation({
          trustedWitnesses: {} as ProofExpectation["trustedWitnesses"],
        }),
      ],
      "UNTRUSTED_WITNESS",
    ],
    ...[Number.NaN, Number.POSITIVE_INFINITY, 1.5].map(
      (
        nowS,
      ): [
        string,
        () => Promise<[unknown, ProofExpectation?]>,
        ProofRejectReason,
      ] => [
        `a nowS of ${nowS}`,
        async () => [await bankProof(), expectation({ nowS })],
        "STALE",
      ],
    ),
    ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY].map(
      (
        maxAgeS,
      ): [
        string,
        () => Promise<[unknown, ProofExpectation?]>,
        ProofRejectReason,
      ] => [
        `a maxAgeS of ${maxAgeS}`,
        async () => [await bankProof(), expectation({ maxAgeS })],
        "STALE",
      ],
    ),
    [
      "stale and malformed data together",
      async () => [
        await proofFor("bank", [1]),
        expectation({ nowS: TIMESTAMP + 90_000 }),
      ],
      "STALE",
    ],
  ];

  it.each(cases)("rejects %s as %s", async (_name, build, reason) => {
    const [proof, exp] = await build();
    expect(await verify(proof, exp)).toStrictEqual({ ok: false, reason });
  });
});

describe("DevProofVerifier acceptance", () => {
  it.each(
    KINDS.map(
      (kind) =>
        [
          kind,
          kind === "payroll" ? bergaji : kind === "ideb" ? kol3 : lancar,
        ] as const,
    ),
  )(
    "accepts a %s proof and returns the persona data",
    async (kind, persona) => {
      const result = await verify(
        await proofFor(kind, payloadOf(kind, persona)),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.source.kind).toBe(kind);
      expect(result.source.data).toStrictEqual(payloadOf(kind, persona));
    },
  );

  it("echoes the timestamp and the claim identifier", async () => {
    const proof = await bankProof();
    const result = await verify(proof);
    expect(result).toMatchObject({
      ok: true,
      timestampS: TIMESTAMP,
      claimIdentifier: proof.claimData.identifier,
    });
  });

  it("accepts a per-month bank proof for the expected month", async () => {
    const payload = bankMonth("2026-10");
    const result = await verify(
      await proofFor("bank", payload, { url: `${URLS.bank}?month=2026-10` }),
      expectation({ month: "2026-10" }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source.data).toStrictEqual(payload);
  });

  it("accepts a per-month QRIS proof for the expected month", async () => {
    const settlements = (lancar.qris?.settlements ?? []).filter((s) =>
      s.date.startsWith("2026-10"),
    );
    const result = await verify(
      await proofFor(
        "qris",
        { ...lancar.qris, settlements },
        { url: `${URLS.qris}?month=2026-10` },
      ),
      expectation({ month: "2026-10" }),
    );
    expect(result.ok).toBe(true);
  });

  it("accepts a statement with a 10-day gap", async () => {
    const result = await verify(await proofFor("bank", celah.statement));
    expect(result.ok).toBe(true);
  });

  it("accepts a statement of exactly 90 days", async () => {
    expect((await verify(await proofFor("bank", trimmedBank(90)))).ok).toBe(
      true,
    );
  });

  it("accepts the boundary timestamps", async () => {
    expect(
      (
        await verify(
          await bankProof(),
          expectation({ nowS: TIMESTAMP + 86_400 }),
        )
      ).ok,
    ).toBe(true);
    expect((await verify(await bankProof({ timestampS: NOW + 300 }))).ok).toBe(
      true,
    );
  });

  it("matches witness addresses case-insensitively", async () => {
    const lower = (TRUSTED.bank[0] as Address).toLowerCase() as Address;
    const result = await verify(
      await bankProof(),
      expectation({ trustedWitnesses: { ...TRUSTED, bank: [lower] } }),
    );
    expect(result.ok).toBe(true);
  });

  it("uses a default maximum age of one day when none is given", async () => {
    const { maxAgeS: _omit, ...rest } = expectation();
    expect((await verify(await bankProof(), rest)).ok).toBe(true);
    expect(
      await verify(await bankProof(), { ...rest, nowS: TIMESTAMP + 86_401 }),
    ).toStrictEqual({ ok: false, reason: "STALE" });
  });
});

describe("DevProofVerifier nullifierInput", () => {
  async function nullifier(
    kind: SourceKind,
    payload: unknown,
    over: Parameters<typeof proofFor>[2] = {},
    exp = expectation(),
  ): Promise<string> {
    const result = await verify(await proofFor(kind, payload, over), exp);
    if (!result.ok) throw new Error(`rejected: ${result.reason}`);
    return result.nullifierInput;
  }

  it("identifies a bank statement by account fingerprint and period", async () => {
    expect(await nullifier("bank", lancar.statement)).toBe(
      canonicalJson({
        kind: "bank",
        subject: lancar.statement.accountFingerprint,
        periodStart: lancar.statement.periodStart,
        periodEnd: lancar.statement.periodEnd,
      }),
    );
  });

  it("identifies QRIS by merchant name and first and last settlement date", async () => {
    const dates = (lancar.qris?.settlements ?? []).map((s) => s.date).sort();
    expect(await nullifier("qris", lancar.qris)).toBe(
      canonicalJson({
        kind: "qris",
        subject: lancar.qris?.merchantName,
        periodStart: dates[0],
        periodEnd: dates[dates.length - 1],
      }),
    );
  });

  it("identifies payroll by employer name and first and last month", async () => {
    const months = (bergaji.payroll?.slips ?? []).map((s) => s.month).sort();
    expect(await nullifier("payroll", bergaji.payroll)).toBe(
      canonicalJson({
        kind: "payroll",
        subject: bergaji.payroll?.employerName,
        periodStart: months[0],
        periodEnd: months[months.length - 1],
      }),
    );
  });

  it("identifies iDeb by applicant only, with no period", async () => {
    expect(await nullifier("ideb", kol3.ideb)).toBe(
      canonicalJson({ kind: "ideb", subject: binding.applicantRef }),
    );
  });

  it("is the same for the same content bound to another application", async () => {
    const other = {
      applicationRef: "app_87654321",
      applicantRef: "user-zyxwvuts",
    };
    expect(
      await nullifier(
        "bank",
        lancar.statement,
        { binding: other },
        expectation(other),
      ),
    ).toBe(await nullifier("bank", lancar.statement));
  });
});

describe("DevProofVerifier robustness", () => {
  it.each([undefined, 42, [], "x", { claimData: null }])(
    "never throws on %j",
    async (value) => {
      expect(await verify(value)).toStrictEqual({
        ok: false,
        reason: "MALFORMED",
      });
    },
  );
});
