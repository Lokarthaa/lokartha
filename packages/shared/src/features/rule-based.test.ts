import { describe, expect, it } from "vitest";
import { canonicalJson, hashCanonical } from "../canonical";
import type { BankStatement } from "../evidence";
import {
  APPLICANT,
  APPLICATION_DATE,
  buildStatement,
  HOLDER,
  healthyQris,
  healthySpecs,
  type TxSpec,
  WINDOW_START,
} from "./extractor-fixtures";
import {
  CASH_DEPOSIT_CONFIDENT_FACTOR,
  RuleBasedExtractor,
} from "./rule-based";
import { EXTRACTOR_RULES_HASH, EXTRACTOR_RULES_V1 } from "./rules";
import { addDays } from "./window";

const extractor = new RuleBasedExtractor();

function extract(statement: BankStatement, extra = {}) {
  return extractor.extract({ statement, applicant: APPLICANT, ...extra });
}

describe("RuleBasedExtractor", () => {
  it("has a model version", () => {
    expect(extractor.modelVersion).toBe("rules-1.1.0");
    const out = extract(buildStatement(healthySpecs()));
    expect(out.modelVersion).toBe("rules-1.1.0");
    expect(out.modelHash).toBe(EXTRACTOR_RULES_HASH);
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
    // gaji 6M + QRIS 0.4M + small credit 1M (0.8) + half of the 0.5M setor tunai (0.7).
    expect(i.incomeConfident).toBe(7_650_000);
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
    // Median daily unique payers (3) times the rules multiplier (4).
    expect(out.inferred.uniquePayersPerMonth).toBe(12);
  });

  it("uses the median of daily QRIS unique payers, so one busy day does not inflate it", () => {
    const q = healthyQris();
    const counts = q.settlements.map((_, i) => (i === 5 ? 500 : 5));
    const out = extract(buildStatement(healthySpecs()), {
      qris: {
        ...q,
        settlements: q.settlements.map((s, i) => ({
          ...s,
          uniquePayers: counts[i] ?? 0,
        })),
      },
    });
    expect(out.inferred.uniquePayersPerMonth).toBe(
      5 * EXTRACTOR_RULES_V1.uniquePayers.dailyMedianToMonthly,
    );
    expect(EXTRACTOR_RULES_V1.uniquePayers.dailyMedianToMonthly).toBe(4);
  });

  it("counts a day as active only when it has sales or salary income", () => {
    const out = extract(
      buildStatement([
        { offset: 0, direction: "in", amount: 100_000, party: "PEMBELI" },
        {
          offset: 1,
          direction: "out",
          amount: 50_000,
          party: "TOKO GROSIR MAKMUR",
        },
        {
          offset: 2,
          direction: "out",
          amount: 50_000,
          desc: "tarik tunai atm",
          party: "ATM",
        },
        { offset: 3, direction: "in", amount: 90_000, party: HOLDER },
        {
          offset: 4,
          direction: "in",
          amount: 70_000,
          party: "PT X",
          desc: "gaji",
        },
        { offset: 5, direction: "in", amount: 9_000_000, party: "ENTAH SIAPA" },
        { offset: 6, direction: "out", amount: 10_000, party: "ENTAH" },
      ]),
    );
    // Sales on day 0 and salary on day 4 count; the rest are not income days.
    expect(out.observed.activeDaysPerWeek[0]).toBe(2);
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

  it("puts income on the right side of the 30-day month and 7-day week edges", () => {
    const sale = (offset: number, amount: number, party: string): TxSpec => ({
      offset,
      direction: "in",
      amount,
      party,
    });
    const out = extract(
      buildStatement([
        sale(29, 100_000, "A"),
        sale(30, 200_000, "B"),
        sale(59, 300_000, "C"),
        sale(60, 400_000, "D"),
        sale(90, 500_000, "E"),
      ]),
    );
    expect(out.inferred.monthlyIncome).toEqual([100_000, 500_000, 900_000]);
    const weeks = new Array<number>(13).fill(0);
    weeks[4] = 300_000;
    weeks[8] = 700_000;
    weeks[12] = 500_000;
    expect(out.inferred.weeklyIncome).toEqual(weeks);
  });

  it("puts income on the right side of the week edges at the ends", () => {
    const sale = (offset: number, amount: number, party: string): TxSpec => ({
      offset,
      direction: "in",
      amount,
      party,
    });
    const out = extract(
      buildStatement([
        sale(0, 100_000, "A"),
        sale(6, 200_000, "B"),
        sale(7, 300_000, "C"),
        sale(83, 400_000, "D"),
        sale(84, 500_000, "E"),
        sale(90, 600_000, "F"),
      ]),
    );
    const weeks = new Array<number>(13).fill(0);
    weeks[0] = 300_000;
    weeks[1] = 300_000;
    weeks[11] = 400_000;
    weeks[12] = 1_100_000;
    expect(out.inferred.weeklyIncome).toEqual(weeks);
  });

  it("separates salary from sales for the stability blend", () => {
    const out = extract(
      buildStatement([
        { offset: 3, direction: "in", amount: 150_000, party: "PEMBELI" },
        {
          offset: 10,
          direction: "in",
          amount: 5_000_000,
          party: "PT MAJU",
          desc: "gaji bulan lalu",
        },
        {
          offset: 40,
          direction: "in",
          amount: 5_500_000,
          party: "PT MAJU",
          desc: "gaji",
        },
      ]),
    );
    expect(out.inferred.salaryPayments).toEqual([5_000_000, 5_500_000]);
    const salaryWeeks = new Array<number>(13).fill(0);
    salaryWeeks[1] = 5_000_000;
    salaryWeeks[5] = 5_500_000;
    expect(out.inferred.weeklySalaryIncome).toEqual(salaryWeeks);
    expect(out.inferred.weeklyIncome[0]).toBe(150_000);
  });

  it("counts cash deposits at half in the confident income base only", () => {
    const out = extract(
      buildStatement([
        { offset: 1, direction: "in", amount: 1_000_001, party: "A" },
        {
          offset: 2,
          direction: "in",
          amount: 1_000_001,
          party: "B",
          desc: "setor tunai",
        },
        { offset: 3, direction: "in", amount: 100_000, party: "C" },
      ]),
    );
    expect(CASH_DEPOSIT_CONFIDENT_FACTOR).toBe(0.5);
    expect(out.inferred.incomeAll).toBe(2_100_002);
    // 1_000_001 + 100_000 confident, plus floor(0.5 * 1_000_001) from the deposit.
    expect(out.inferred.incomeConfident).toBe(1_100_001 + 500_000);
    expect(out.inferred.weeklyIncome.reduce((a, b) => a + b, 0)).toBe(
      2_100_002,
    );
  });
});
