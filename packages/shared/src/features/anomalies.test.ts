import { describe, expect, it } from "vitest";
import type { Anomaly, AnomalyCode } from "./anomalies";
import {
  APPLICANT,
  buildStatement,
  HOLDER,
  healthyQris,
  healthySpecs,
  type TxSpec,
} from "./extractor-fixtures";
import { RuleBasedExtractor } from "./rule-based";

const extractor = new RuleBasedExtractor();

function codes(anomalies: Anomaly[]): AnomalyCode[] {
  return anomalies.map((a) => a.code);
}

function run(
  specs: TxSpec[],
  over: Partial<Parameters<typeof buildStatement>[1]> = {},
  qris?: ReturnType<typeof healthyQris>,
) {
  return extractor.extract({
    statement: buildStatement(specs, over),
    ...(qris ? { qris } : {}),
    applicant: APPLICANT,
  });
}

describe("anomalies", () => {
  it("a healthy applicant has no anomalies", () => {
    const out = run(healthySpecs(), {}, healthyQris());
    expect(out.anomalies).toEqual([]);
    expect(out.needsManualReview).toBe(false);
    expect(out.observed.coverageDays).toBe(91);
    expect(out.observed.balanceContinuous).toBe(true);
  });

  it("PERIOD_GAP when coverage starts at window day 30", () => {
    const out = run(healthySpecs(30), { periodStartOffset: 30 });
    const gap = out.anomalies.find((a) => a.code === "PERIOD_GAP");
    expect(gap?.severity).toBe("high");
    expect(out.observed.coverageDays).toBe(61);
    expect(out.needsManualReview).toBe(true);
  });

  it("PERIOD_GAP for a 7 day silence of a daily-active applicant", () => {
    const specs = healthySpecs().filter((s) => s.offset < 40 || s.offset > 46);
    const out = run(specs);
    expect(codes(out.anomalies)).toContain("PERIOD_GAP");
  });

  it("no PERIOD_GAP for a 6 day silence", () => {
    const specs = healthySpecs().filter((s) => s.offset < 40 || s.offset > 45);
    expect(codes(run(specs).anomalies)).not.toContain("PERIOD_GAP");
  });

  it("no gap anomaly for a sparse applicant with long silences but full coverage", () => {
    const specs: TxSpec[] = [];
    for (let d = 0; d <= 90; d += 10) {
      specs.push({
        offset: d,
        direction: "in",
        amount: 500_000,
        party: `P${d}`,
      });
    }
    expect(codes(run(specs).anomalies)).not.toContain("PERIOD_GAP");
  });

  it("CIRCULAR_TRANSFER needs two matched in/out pairs", () => {
    const pair = (o: number): TxSpec[] => [
      { offset: o, direction: "in", amount: 2_000_000, party: "CV PUTAR" },
      { offset: o + 3, direction: "out", amount: 1_950_000, party: "CV PUTAR" },
    ];
    const once = run([...healthySpecs(), ...pair(20)]);
    expect(codes(once.anomalies)).not.toContain("CIRCULAR_TRANSFER");
    const twice = run([...healthySpecs(), ...pair(20), ...pair(50)]);
    const c = twice.anomalies.find((a) => a.code === "CIRCULAR_TRANSFER");
    expect(c?.severity).toBe("high");
    expect(c?.evidence.pairs).toBe(2);
  });

  it("no CIRCULAR_TRANSFER for own-account moves between holder accounts", () => {
    const pair = (o: number): TxSpec[] => [
      { offset: o, direction: "in", amount: 2_000_000, party: HOLDER },
      { offset: o + 3, direction: "out", amount: 1_950_000, party: HOLDER },
    ];
    const out = run([...healthySpecs(), ...pair(20), ...pair(50)]);
    expect(codes(out.anomalies)).not.toContain("CIRCULAR_TRANSFER");
  });

  it("no CIRCULAR_TRANSFER when amounts differ by more than 5%", () => {
    const pair = (o: number): TxSpec[] => [
      { offset: o, direction: "in", amount: 2_000_000, party: "CV PUTAR" },
      { offset: o + 3, direction: "out", amount: 1_800_000, party: "CV PUTAR" },
    ];
    const out = run([...healthySpecs(), ...pair(20), ...pair(50)]);
    expect(codes(out.anomalies)).not.toContain("CIRCULAR_TRANSFER");
  });

  it("PRE_APPLICATION_SPIKE when last 30 days exceed 1.5x prior average", () => {
    const specs = healthySpecs();
    specs.push({
      offset: 80,
      direction: "in",
      amount: 6_000_000,
      party: "PEMBELI BESAR",
    });
    const out = run(specs);
    const s = out.anomalies.find((a) => a.code === "PRE_APPLICATION_SPIKE");
    expect(s?.severity).toBe("medium");
  });

  it("BALANCE_DISCONTINUITY when a balance does not chain", () => {
    const st = buildStatement(healthySpecs());
    const tx = st.transactions[40];
    if (!tx) throw new Error("fixture");
    tx.balanceAfter += 12_345;
    const out = extractor.extract({ statement: st, applicant: APPLICANT });
    const b = out.anomalies.find((a) => a.code === "BALANCE_DISCONTINUITY");
    expect(b?.severity).toBe("high");
    expect(out.observed.balanceContinuous).toBe(false);
  });

  it("QRIS_MISMATCH when settlements are 20% above statement credits", () => {
    const out = run(healthySpecs(), {}, healthyQris(1.2));
    const q = out.anomalies.find((a) => a.code === "QRIS_MISMATCH");
    expect(q?.severity).toBe("medium");
    expect(out.needsManualReview).toBe(false);
  });

  it("no QRIS_MISMATCH within 10%", () => {
    const out = run(healthySpecs(), {}, healthyQris(1.05));
    expect(codes(out.anomalies)).not.toContain("QRIS_MISMATCH");
  });

  it("LOW_CONFIDENCE when incoming credits are mostly unclassified", () => {
    const specs: TxSpec[] = [];
    for (let d = 0; d <= 90; d++) {
      specs.push({
        offset: d,
        direction: "in",
        amount: 3_000_000,
        party: `PT X${d % 5}`,
      });
    }
    const out = run(specs);
    const l = out.anomalies.find((a) => a.code === "LOW_CONFIDENCE");
    expect(l?.severity).toBe("medium");
    expect(out.needsManualReview).toBe(true);
  });

  it("anomaly evidence carries no names or account identifiers", () => {
    const pair = (o: number): TxSpec[] => [
      { offset: o, direction: "in", amount: 2_000_000, party: "CV PUTAR" },
      { offset: o + 3, direction: "out", amount: 1_950_000, party: "CV PUTAR" },
    ];
    const out = extractor.extract({
      statement: buildStatement([...healthySpecs(), ...pair(20), ...pair(50)], {
        holder: "Budi Santoso",
      }),
      qris: healthyQris(1.2),
      applicant: { ...APPLICANT, accountReusedByOtherApplicant: true },
    });
    expect(codes(out.anomalies)).toEqual(
      expect.arrayContaining([
        "ACCOUNT_NAME_MISMATCH",
        "ACCOUNT_REUSED",
        "CIRCULAR_TRANSFER",
        "QRIS_MISMATCH",
      ]),
    );
    const text = JSON.stringify(out.anomalies).toLowerCase();
    for (const secret of [
      "budi",
      "santoso",
      "siti",
      "aminah",
      "putar",
      "fp-test-1",
    ]) {
      expect(text).not.toContain(secret);
    }
    for (const a of out.anomalies) {
      for (const v of Object.values(a.evidence)) {
        if (typeof v === "string") expect(v).toMatch(/^[a-z_]+$/);
      }
    }
  });
});

describe("LOW_CONFIDENCE threshold", () => {
  const smallCredits = (n: number): TxSpec[] =>
    Array.from({ length: n }, (_, i) => ({
      offset: i * 5,
      direction: "in" as const,
      amount: 150_000,
      party: `PEMBELI ${i}`,
    }));

  it.each([6, 7, 8, 9, 10, 11, 12])(
    "%i credits at exactly 0.80 do not fire despite float drift",
    (n) => {
      const out = run(smallCredits(n));
      expect(out.inferred.avgIncomingConfidence).toBe(0.8);
      expect(codes(out.anomalies)).not.toContain("LOW_CONFIDENCE");
    },
  );

  it("fires when the average is 0.799", () => {
    const specs: TxSpec[] = [
      ...Array.from({ length: 99 }, (_, i) => ({
        offset: i % 91,
        direction: "in" as const,
        amount: 150_000,
        party: `PEMBELI ${i}`,
      })),
      {
        offset: 10,
        direction: "in",
        amount: 150_000,
        party: "PEMBELI X",
        desc: "setor tunai",
      },
    ];
    const out = run(specs);
    expect(out.inferred.avgIncomingConfidence).toBe(0.799);
    const low = out.anomalies.find((a) => a.code === "LOW_CONFIDENCE");
    expect(low?.evidence.avgIncomingConfidence).toBe(0.799);
  });
});

describe("CIRCULAR_TRANSFER ignores rows without a real counterparty", () => {
  const pairs = (party: string, inDesc?: string, outDesc?: string): TxSpec[] =>
    [20, 50].flatMap((o) => [
      {
        offset: o,
        direction: "in" as const,
        amount: 2_000_000,
        party,
        ...(inDesc ? { desc: inDesc } : {}),
      },
      {
        offset: o + 3,
        direction: "out" as const,
        amount: 1_950_000,
        party,
        ...(outDesc ? { desc: outDesc } : {}),
      },
    ]);

  it("skips nameless transfers", () => {
    const out = run([...healthySpecs(), ...pairs("")]);
    expect(codes(out.anomalies)).not.toContain("CIRCULAR_TRANSFER");
  });

  it("skips named cash deposits against cash withdrawals", () => {
    const out = run([
      ...healthySpecs(),
      ...pairs("AGEN BUDI", "setor tunai", "tarik tunai atm"),
    ]);
    expect(codes(out.anomalies)).not.toContain("CIRCULAR_TRANSFER");
  });

  it("still flags a named loop", () => {
    const out = run([...healthySpecs(), ...pairs("CV PUTAR")]);
    expect(codes(out.anomalies)).toContain("CIRCULAR_TRANSFER");
  });
});
