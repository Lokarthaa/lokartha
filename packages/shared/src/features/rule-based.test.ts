import { describe, expect, it } from "vitest";
import { canonicalJson, hashCanonical } from "../canonical";
import type { BankStatement } from "../evidence";
import {
  APPLICANT,
  APPLICATION_DATE,
  buildStatement,
  healthyQris,
  healthySpecs,
  type TxSpec,
  WINDOW_START,
} from "./extractor-fixtures";
import { RuleBasedExtractor } from "./rule-based";
import { addDays } from "./window";

const extractor = new RuleBasedExtractor();

function extract(statement: BankStatement, extra = {}) {
  return extractor.extract({ statement, applicant: APPLICANT, ...extra });
}

describe("RuleBasedExtractor", () => {
  it("has a model version", () => {
    expect(extractor.modelVersion).toBe("rules-1.0.0");
    expect(extract(buildStatement(healthySpecs())).modelVersion).toBe(
      "rules-1.0.0",
    );
  });

  it("uses only the last 91 days of a 180 day statement", () => {
    const long: TxSpec[] = [];
    for (let d = -89; d <= 90; d++) {
      long.push({
        offset: d,
        direction: "in",
        amount: 150_000,
        party: `PEMBELI ${(d % 6) + 7}`,
      });
    }
    const st = buildStatement(long, { periodStartOffset: -89 });
    const out = extract(st);
    expect(out.observed.coverageDays).toBe(91);
    expect(out.inferred.transactions).toHaveLength(91);
    expect(out.observed.weeklyIn).toHaveLength(13);
    expect(out.observed.weeklyIn.reduce((a, b) => a + b, 0)).toBe(91 * 150_000);
    expect(out.anomalies.map((a) => a.code)).not.toContain("PERIOD_GAP");
    expect(out.window).toEqual({
      start: WINDOW_START,
      end: addDays(APPLICATION_DATE, -1),
    });
  });

  it("a loan disbursement is credit data: no spike, no income, kept as observation", () => {
    const base = buildStatement(healthySpecs());
    const withLoan = buildStatement([
      ...healthySpecs(),
      {
        offset: 75,
        direction: "in",
        amount: 10_000_000,
        party: "PINJAM KILAT TIRUAN",
        desc: "pencairan pinjaman",
      },
    ]);
    const a = extract(base);
    const b = extract(withLoan);
    expect(b.anomalies.map((x) => x.code)).not.toContain(
      "PRE_APPLICATION_SPIKE",
    );
    expect(b.inferred.incomeAll).toBe(a.inferred.incomeAll);
    expect(b.creditObservations).toHaveLength(1);
    expect(b.creditObservations[0]?.category).toBe("pinjaman");
    expect(b.creditObservations[0]?.amount).toBe(10_000_000);
    expect(b.inferred.transactions.some((t) => t.category === "pinjaman")).toBe(
      false,
    );
    expect(b.observed).toEqual(a.observed);
    expect(b.inferred.weeklyIncome).toEqual(a.inferred.weeklyIncome);
    expect(b.observed.balanceContinuous).toBe(true);
  });

  it("an unchained balance caused by a loan still counts (balance uses all rows)", () => {
    const st = buildStatement([
      ...healthySpecs(),
      {
        offset: 75,
        direction: "in",
        amount: 10_000_000,
        party: "PINJAM KILAT TIRUAN",
        desc: "pencairan pinjaman",
      },
    ]);
    // Remove the loan row: later balances no longer chain.
    st.transactions = st.transactions.filter((t) => t.amount !== 10_000_000);
    const out = extract(st);
    expect(out.anomalies.map((a) => a.code)).toContain("BALANCE_DISCONTINUITY");
  });

  it("name mismatch and reused account are blocking and need manual review", () => {
    const mismatch = extractor.extract({
      statement: buildStatement(healthySpecs(), { holder: "Budi Santoso" }),
      applicant: APPLICANT,
    });
    const m = mismatch.anomalies.find(
      (a) => a.code === "ACCOUNT_NAME_MISMATCH",
    );
    expect(m?.severity).toBe("blocking");
    expect(mismatch.needsManualReview).toBe(true);

    const reused = extractor.extract({
      statement: buildStatement(healthySpecs()),
      applicant: { ...APPLICANT, accountReusedByOtherApplicant: true },
    });
    const r = reused.anomalies.find((a) => a.code === "ACCOUNT_REUSED");
    expect(r?.severity).toBe("blocking");
    expect(reused.needsManualReview).toBe(true);
  });

  it("name matching ignores titles and case", () => {
    const out = extractor.extract({
      statement: buildStatement(healthySpecs(), { holder: "HJ. SITI AMINAH" }),
      applicant: APPLICANT,
    });
    expect(out.anomalies.map((a) => a.code)).not.toContain(
      "ACCOUNT_NAME_MISMATCH",
    );
  });

  it("is deterministic: same input gives the same outputHash", () => {
    const input = {
      statement: buildStatement(healthySpecs()),
      qris: healthyQris(),
      applicant: APPLICANT,
    };
    const a = extractor.extract(input);
    const b = extractor.extract(input);
    expect(a.outputHash).toBe(b.outputHash);
    expect(a.outputHash).toMatch(/^0x[0-9a-f]{64}$/);
    const { outputHash, ...rest } = a;
    expect(hashCanonical(rest)).toBe(outputHash);
    const c = extractor.extract({
      ...input,
      applicant: { ...APPLICANT, accountReusedByOtherApplicant: true },
    });
    expect(c.outputHash).not.toBe(a.outputHash);
  });

  it("output is JSON-plain", () => {
    const out = extract(buildStatement(healthySpecs()));
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
    expect(() => canonicalJson(out)).not.toThrow();
  });

  it("zero income yields no NaN anywhere and hashes fine", () => {
    const out = extract(
      buildStatement([
        {
          offset: 5,
          direction: "out",
          amount: 100_000,
          party: "TOKO GROSIR MAKMUR",
        },
      ]),
    );
    expect(out.inferred.salaryShare).toBe(0);
    expect(out.inferred.avgIncomingConfidence).toBe(0);
    expect(out.inferred.uniquePayersPerMonth).toBe(0);
    expect(out.inferred.incomeAll).toBe(0);
    expect(() => hashCanonical(out)).not.toThrow();
    for (const a of out.anomalies) {
      for (const v of Object.values(a.evidence)) {
        expect(typeof v === "string" || Number.isFinite(v)).toBe(true);
      }
    }
  });

  it("empty statement does not throw", () => {
    const out = extract(buildStatement([]));
    expect(out.observed.coverageDays).toBe(91);
    expect(out.inferred.negativeMonths).toBe(0);
  });

  it("computes income, salary share, buckets and expense", () => {
    const specs: TxSpec[] = [
      {
        offset: 1,
        direction: "in",
        amount: 3_000_000,
        party: "PT MAJU BERSAMA",
        desc: "gaji bulan 1",
      },
      {
        offset: 31,
        direction: "in",
        amount: 3_000_000,
        party: "PT MAJU BERSAMA",
        desc: "gaji bulan 2",
      },
      { offset: 10, direction: "in", amount: 1_000_000, party: "PEMBELI A" },
      {
        offset: 70,
        direction: "in",
        amount: 400_000,
        party: "QRIS SETTLEMENT",
        desc: "settlement qris",
      },
      {
        offset: 70,
        direction: "in",
        amount: 500_000,
        party: "X",
        desc: "setor tunai",
      },
      {
        offset: 12,
        direction: "out",
        amount: 200_000,
        party: "TOKO GROSIR MAKMUR",
      },
      {
        offset: 40,
        direction: "out",
        amount: 9_000_000,
        party: "TOKO GROSIR MAKMUR",
      },
      { offset: 41, direction: "out", amount: 50_000, party: "ENTAH" },
    ];
    const out = extract(buildStatement(specs), {
      payroll: {
        employerName: "PT Maju Bersama",
        slips: [{ month: "2026-03", netSalary: 6_000_000 }],
      },
    });
    const i = out.inferred;
    expect(i.monthlyIncome).toEqual([4_000_000, 3_000_000, 900_000]);
    expect(i.weeklyIncome).toHaveLength(13);
    expect(i.weeklyIncome[0]).toBe(3_000_000);
    // gaji 6M + QRIS 0.4M + small credit 1M (0.8); setor tunai (0.7) stays upper-bound only.
    expect(i.incomeConfident).toBe(7_400_000);
    expect(i.incomeAll).toBe(7_900_000);
    expect(i.salaryShare).toBeCloseTo(6_000_000 / 7_900_000, 10);
    expect(i.businessExpense).toBe(9_200_000);
    expect(i.otherDebits).toBe(50_000);
    expect(i.negativeMonths).toBe(1);
    expect(out.observed.sourceCount).toBe(2);
    expect(out.observed.uniqueCounterpartiesIn).toBe(4);
  });

  it("uses QRIS uniquePayers when present, else distinct penjualan payers / 3", () => {
    const st = buildStatement(healthySpecs());
    const noQris = extract(st);
    expect(noQris.inferred.uniquePayersPerMonth).toBeCloseTo(7 / 3, 10);
    const q = healthyQris();
    const withPayers = {
      ...q,
      settlements: q.settlements.map((s) => ({ ...s, uniquePayers: 3 })),
    };
    const out = extract(st, { qris: withPayers });
    expect(out.observed.sourceCount).toBe(2);
    expect(out.inferred.uniquePayersPerMonth).toBeCloseTo(
      (31 * 3 * 30) / 91,
      10,
    );
  });

  it("accountAgeMonths is whole months to the window end", () => {
    const st = buildStatement(healthySpecs(), {
      accountOpenedAt: "2025-01-20",
    });
    expect(extract(st).observed.accountAgeMonths).toBe(14);
    expect(
      extract(buildStatement(healthySpecs())).observed.accountAgeMonths,
    ).toBeNull();
  });

  it("sourceCount counts payroll only with a slip inside the window", () => {
    const st = buildStatement(healthySpecs());
    const slip = (month: string) => ({ month, netSalary: 3_000_000 });
    const withSlips = (slips: { month: string; netSalary: number }[]) =>
      extract(st, {
        qris: healthyQris(),
        payroll: { employerName: "PT X", slips },
      }).observed.sourceCount;
    expect(withSlips([slip("2026-03")])).toBe(3);
    expect(withSlips([])).toBe(2);
    expect(withSlips([slip("2025-06")])).toBe(2);
  });

  it("sourceCount ignores QRIS settlements that are empty or outside the window", () => {
    const st = buildStatement(healthySpecs());
    const count = (
      settlements: ReturnType<typeof healthyQris>["settlements"],
    ) =>
      extract(st, { qris: { merchantName: "Warung", settlements } }).observed
        .sourceCount;
    expect(count([])).toBe(1);
    expect(
      count([
        {
          date: "2025-01-01",
          grossAmount: 1,
          netAmount: 1,
          transactionCount: 1,
        },
      ]),
    ).toBe(1);
    expect(count(healthyQris().settlements)).toBe(2);
  });
});
