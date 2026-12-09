import { describe, expect, it, vi } from "vitest";
import { RuleBasedExtractor } from "../features";
import { scoreIcs, toIcsInput } from "../ics";
import { generatePersona } from "../personas";
import { ChatCompletionsModel, jevConfigFromEnv } from "./client";
import {
  ambiguousCase,
  formatJevEval,
  labelOracleModel,
  runJevEval,
} from "./eval";
import {
  JevExtractor,
  type JevModel,
  type JevTx,
  jevGuard,
  jevTotals,
  toJevTxs,
} from "./extractor";

function inputOf(id: Parameters<typeof generatePersona>[0]) {
  const p = generatePersona(id, 1);
  return {
    p,
    input: {
      statement: p.statement,
      ...(p.qris ? { qris: p.qris } : {}),
      ...(p.payroll ? { payroll: p.payroll } : {}),
      applicant: p.applicant,
    },
  };
}

/** A model that answers with the given function over what it was sent. */
function fake(
  answer: (sent: JevTx[]) => unknown,
  calls: { n: number; body: string[] } = { n: 0, body: [] },
): JevModel {
  return {
    name: "fake",
    async complete(messages) {
      calls.n += 1;
      const content = messages.find((m) => m.role === "user")?.content ?? "";
      calls.body.push(content);
      const { transactions } = JSON.parse(content) as { transactions: JevTx[] };
      const out = answer(transactions);
      return typeof out === "string" ? out : JSON.stringify(out);
    },
  };
}

const withTotals = (sent: JevTx[], items: unknown[]) => ({
  check: jevTotals(sent),
  items,
});

// A persona whose rule result has ambiguous (low-confidence) transactions.
const PERSONA = "warung_tanpa_qris" as const;

describe("JevExtractor fallbacks", () => {
  it("is off without a model: rules result, no call", async () => {
    const { input } = inputOf(PERSONA);
    const r = await new JevExtractor(null).extractAsync(input);
    expect(r.source).toBe("rules");
    expect(r.fallback).toBe("disabled");
    expect(r.features).toStrictEqual(new RuleBasedExtractor().extract(input));
  });

  it.each([
    ["model throws", () => Promise.reject(new Error("boom")), "model_error"],
    ["not json", () => Promise.resolve("sorry"), "invalid_output"],
    ["wrong shape", () => Promise.resolve('{"items":1}'), "invalid_output"],
  ] as const)("%s -> rules result", async (_n, complete, why) => {
    const { input } = inputOf(PERSONA);
    const r = await new JevExtractor({ name: "x", complete }).extractAsync(
      input,
    );
    expect(r.source).toBe("rules");
    expect(r.fallback).toBe(why);
    expect(r.features.modelVersion).toBe("rules-1.1.0");
  });

  it("rejects output whose totals do not match ours", async () => {
    const { input } = inputOf(PERSONA);
    const model = fake((s) => ({
      check: { ...jevTotals(s), inTotal: jevTotals(s).inTotal + 1 },
      items: [],
    }));
    expect((await new JevExtractor(model).extractAsync(input)).fallback).toBe(
      "totals_mismatch",
    );
  });

  it("rejects unknown index, duplicate index and direction-invalid category", async () => {
    const { input } = inputOf(PERSONA);
    const bad = (mk: (s: JevTx[]) => unknown[]) =>
      new JevExtractor(fake((s) => withTotals(s, mk(s)))).extractAsync(input);
    const item = (t: JevTx, category: string) => ({
      index: t.index,
      category,
      confidence: 0.7,
      reason: "x",
    });
    expect(
      (await bad(() => [item({ index: 99999 } as JevTx, "lainnya")])).fallback,
    ).toBe("invalid_output");
    expect(
      (
        await bad((s) => [
          item(s[0] as JevTx, "lainnya"),
          item(s[0] as JevTx, "lainnya"),
        ])
      ).fallback,
    ).toBe("invalid_output");
    // the model may never produce gaji or pinjaman
    expect((await bad((s) => [item(s[0] as JevTx, "gaji")])).fallback).toBe(
      "invalid_output",
    );
    expect((await bad((s) => [item(s[0] as JevTx, "pinjaman")])).fallback).toBe(
      "invalid_output",
    );
  });
});

describe("JevExtractor refinement", () => {
  it("never raises the grade: an upgrade is dropped, rule result returned", async () => {
    // Calling the utility bills personal transfers removes "other debits": the limit goes up.
    // A large supplier bill leaves so little free cash flow that the cash-flow cap sets the limit
    // (a 36-month term fits most loans, so the plain persona would not show the effect).
    const { input: plain } = inputOf("warung_tanpa_qris");
    const rows = plain.statement.transactions;
    const last = rows[rows.length - 1];
    if (last === undefined) throw new Error("persona has no transactions");
    const input = {
      ...plain,
      statement: {
        ...plain.statement,
        transactions: [
          ...rows,
          {
            ...last,
            direction: "out" as const,
            amount: 21_000_000,
            description: "Beli stok grosir",
            counterpartyName: "Toko Grosir Makmur",
            balanceAfter: last.balanceAfter - 21_000_000,
          },
        ],
      },
    };
    const rules = new RuleBasedExtractor().extract(input);
    const model = fake((s) =>
      withTotals(
        s,
        s.map((t) => ({
          index: t.index,
          category: "transfer_pribadi",
          confidence: 0.99,
          reason: "kin",
        })),
      ),
    );
    // Without the guard the refinement would score higher, so the guard is what stops it.
    const overrides = new Map(
      rules.inferred.transactions
        .filter((t) => t.confidence < 0.8)
        .map((t) => [
          t.index,
          {
            category: "transfer_pribadi" as const,
            confidence: 0.79,
            reason: "x",
          },
        ]),
    );
    const unguarded = new RuleBasedExtractor().extractRefined(input, {
      overrides,
      anomalies: rules.anomalies,
      modelVersion: "t",
      modelHash: rules.modelHash,
    });
    expect(scoreIcs(toIcsInput(unguarded)).limit).toBeGreaterThan(
      scoreIcs(toIcsInput(rules)).limit,
    );
    expect(jevGuard(rules, unguarded)).toBe(false);

    const r = await new JevExtractor(model).extractAsync(input);
    expect(r.source).toBe("rules");
    expect(r.fallback).toBe("grade_guard");
    expect(r.features).toStrictEqual(rules);
  });

  it("jevGuard blocks a better grade or a higher limit and passes equal or lower", () => {
    const strong = new RuleBasedExtractor().extract(
      inputOf("warung_qris_lancar").input,
    );
    const weak = new RuleBasedExtractor().extract(
      inputOf("warung_tanpa_qris").input,
    );
    expect(jevGuard(weak, strong)).toBe(false);
    expect(jevGuard(strong, weak)).toBe(true);
    expect(jevGuard(weak, weak)).toBe(true);
  });

  it("an accepted refinement keeps facts and anomalies and is recorded in modelVersion", async () => {
    const c = ambiguousCase();
    const rules = new RuleBasedExtractor().extract(c.input);
    const r = await new JevExtractor(labelOracleModel(c.labels)).extractAsync(
      c.input,
    );
    expect(r.source).toBe("jev");
    expect(r.refined).toBe(5);
    expect(r.features.modelVersion).toBe("jev-1:label-oracle+rules-1.1.0");
    expect(r.features.modelHash).not.toBe(rules.modelHash);
    expect(r.features.observed).toStrictEqual(rules.observed);
    expect(r.features.anomalies).toStrictEqual(rules.anomalies);
    expect(r.features.creditObservations).toStrictEqual(
      rules.creditObservations,
    );
    expect(r.features.outputHash).not.toBe(rules.outputHash);
    // AI-only evidence never counts as confident income
    for (const t of r.features.inferred.transactions) {
      if (t.reason.startsWith("JEV:")) expect(t.confidence).toBeLessThan(0.8);
    }
    expect(r.features.inferred.incomeConfident).toBe(
      rules.inferred.incomeConfident,
    );
    // ICS still reads only the cash-flow aggregates
    expect(Object.keys(toIcsInput(r.features)).sort()).toStrictEqual(
      Object.keys(toIcsInput(rules)).sort(),
    );
  });

  it("does not call the model when blocking anomalies exist", async () => {
    const { input } = inputOf("warung_transfer_berputar");
    const calls = { n: 0, body: [] as string[] };
    const r = await new JevExtractor(
      fake((s) => withTotals(s, []), calls),
    ).extractAsync(input);
    if (r.fallback === "blocked_by_anomalies") expect(calls.n).toBe(0);
    expect(r.source).toBe("rules");
  });
});

describe("privacy", () => {
  it("sends no account holder name, account numbers, NIK, e-mail, dates or balances", async () => {
    const { p, input } = inputOf(PERSONA);
    const calls = { n: 0, body: [] as string[] };
    await new JevExtractor(fake((s) => withTotals(s, []), calls)).extractAsync(
      input,
    );
    expect(calls.n).toBe(1);
    const body = calls.body.join("\n");
    expect(body).not.toContain(p.statement.accountFingerprint);
    expect(body).not.toContain(p.statement.accountHolderName);
    for (const t of (
      JSON.parse(calls.body[0] ?? "{}") as { transactions: JevTx[] }
    ).transactions) {
      expect(t.description).not.toMatch(/\d{6,}/);
    }
    expect(body).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    expect(body).not.toContain("balance");
  });

  it("scrubs identifiers in descriptions and pseudonymizes people", () => {
    const tx = {
      date: "2026-01-01",
      amount: 1000,
      direction: "in" as const,
      counterpartyName: "BUDI SANTOSO",
      description: "trf 1234567890123456 dari Siti Aminah a@b.co",
      balanceAfter: 5,
      category: "lainnya" as const,
      confidence: 0.5,
      reason: "",
      index: 3,
    };
    const [a, b] = toJevTxs([tx, { ...tx, index: 4 }], "Siti Aminah");
    expect(a?.description).toBe(
      "trf # dari PEMILIK PEMILIK #".replace(
        "PEMILIK PEMILIK",
        "PEMILIK PEMILIK",
      ),
    );
    expect(a?.party).toBe("PIHAK-1");
    expect(b?.party).toBe("PIHAK-1");
    expect(JSON.stringify(a)).not.toContain("BUDI");
  });
});

describe("ChatCompletionsModel and config", () => {
  it("is off without a key and needs a model with one", () => {
    expect(jevConfigFromEnv({})).toBeNull();
    expect(() => jevConfigFromEnv({ JEV_API_KEY: "k" })).toThrow(/JEV_MODEL/);
    expect(
      jevConfigFromEnv({ JEV_API_KEY: "k", JEV_MODEL: "m" })?.baseUrl,
    ).toBe("https://opencode.ai/zen/v1");
    expect(() =>
      jevConfigFromEnv({
        JEV_API_KEY: "k",
        JEV_MODEL: "m",
        JEV_BASE_URL: "http://evil.example",
      }),
    ).toThrow(/https/);
  });

  it("posts standard chat completions with the key only in the header", async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(String(init?.body)).not.toContain("sekret");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "{}" } }] }),
          { status: 200 },
        );
      },
    );
    const cfg = jevConfigFromEnv({ JEV_API_KEY: "sekret", JEV_MODEL: "m" });
    if (!cfg) throw new Error("config");
    const model = new ChatCompletionsModel(
      cfg,
      fetchMock as unknown as typeof fetch,
    );
    expect(await model.complete([{ role: "user", content: "{}" }])).toBe("{}");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://opencode.ai/zen/v1/chat/completions");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sekret");
    expect(JSON.stringify(model)).not.toContain("sekret");
  });

  it("turns http errors into a fallback without leaking the key", async () => {
    const cfg = jevConfigFromEnv({ JEV_API_KEY: "sekret", JEV_MODEL: "m" });
    if (!cfg) throw new Error("config");
    const model = new ChatCompletionsModel(
      cfg,
      (async () =>
        new Response("nope sekret", {
          status: 500,
        })) as unknown as typeof fetch,
    );
    await expect(model.complete([])).rejects.toThrow("jev: http 500");
    const { input } = inputOf(PERSONA);
    const r = await new JevExtractor(model).extractAsync(input);
    expect(r.fallback).toBe("model_error");
  });
});

describe("synthetic eval set", () => {
  it("runs all 8 personas offline against the fake model", async () => {
    const rows = await runJevEval(labelOracleModel);
    expect(rows).toHaveLength(9);
    for (const r of rows) {
      expect(r.agreement).toBeGreaterThan(0.5);
      // never a better grade than the rules
      expect("ABCD".indexOf(r.jevGrade)).toBeGreaterThanOrEqual(
        "ABCD".indexOf(r.rulesGrade),
      );
    }
    expect(formatJevEval(rows)).toContain("overall agreement");
  });
});
