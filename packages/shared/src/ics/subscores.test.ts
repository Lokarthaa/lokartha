import { describe, expect, it } from "vitest";
import { strongInput } from "./fixtures";
import {
  cashflowScore,
  coefficientOfVariation,
  evidenceScore,
  patternScore,
  stabilityScore,
  trendPercentPerWeek,
} from "./subscores";

const weeks = (values: number[]): number[] => values;

describe("coefficientOfVariation", () => {
  it("is std over mean (population)", () => {
    expect(coefficientOfVariation([100, 100, 100])).toBe(0);
    expect(coefficientOfVariation([50, 150])).toBeCloseTo(0.5, 10);
  });

  it("is null when the mean is not positive", () => {
    expect(coefficientOfVariation([0, 0, 0])).toBeNull();
    expect(coefficientOfVariation([])).toBeNull();
  });
});

describe("stabilityScore", () => {
  it("maps CV 0.2 to 100, 0.8 to 0 and 0.5 to 50 on weekly income", () => {
    // Two-point series with mean 100 and population std = cv * 100.
    const at = (cv: number): number[] => {
      const d = cv * 100;
      return [100 - d, 100 + d];
    };
    const input = (cv: number) => strongInput({ weeklyIncome: at(cv) });
    expect(stabilityScore(input(0.2))).toBeCloseTo(100, 8);
    expect(stabilityScore(input(0.8))).toBeCloseTo(0, 8);
    expect(stabilityScore(input(0.5))).toBeCloseTo(50, 8);
  });

  it("is 0 for zero income, never NaN", () => {
    const s = stabilityScore(strongInput({ weeklyIncome: weeks([0, 0, 0]) }));
    expect(s).toBe(0);
  });

  it("scores salary on the CV of individual pay amounts", () => {
    const pay = (payments: number[]) =>
      stabilityScore(strongInput({ salaryShare: 1, salaryPayments: payments }));
    expect(pay([6_000_000, 6_000_000, 6_000_000])).toBe(100);
    // Population CV of [3, 6, 9] is sqrt(6) / 6 = 0.408248...
    const cv = Math.sqrt(6) / 6;
    expect(pay([3_000_000, 6_000_000, 9_000_000])).toBeCloseTo(
      ((0.8 - cv) / 0.6) * 100,
      8,
    );
    expect(pay([])).toBe(0);
    expect(pay([4_000_000])).toBe(100);
  });

  it("blends pay and sales stability by salary share", () => {
    const spiky = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 30_000_000];
    const input = (share: number) =>
      strongInput({
        weeklyIncome: spiky,
        weeklySalaryIncome: new Array<number>(13).fill(0),
        salaryShare: share,
        salaryPayments: [5_000_000, 5_000_000, 5_000_000],
      });
    // Sales are spiky (0) and pay is steady (100).
    expect(stabilityScore(input(0))).toBe(0);
    expect(stabilityScore(input(0.25))).toBeCloseTo(25, 8);
    expect(stabilityScore(input(0.5))).toBeCloseTo(50, 8);
    expect(stabilityScore(input(1))).toBe(100);
  });

  it("measures sales stability on non-salary income only", () => {
    const salary = [
      10_000_000, 0, 0, 0, 10_000_000, 0, 0, 0, 10_000_000, 0, 0, 0, 0,
    ];
    const sales = new Array<number>(13).fill(500_000);
    const weeklyIncome = salary.map((v, i) => v + (sales[i] ?? 0));
    const s = stabilityScore(
      strongInput({
        weeklyIncome,
        weeklySalaryIncome: salary,
        salaryShare: 0,
        salaryPayments: [10_000_000, 10_000_000, 10_000_000],
      }),
    );
    expect(s).toBe(100);
  });

  it("has no jump at the old 0.5 salary-share switch", () => {
    const sales = [
      900_000, 100_000, 700_000, 300_000, 800_000, 200_000, 600_000, 400_000,
      900_000, 100_000, 700_000, 300_000, 500_000,
    ];
    const salary = [0, 0, 0, 0, 5_000_000, 0, 0, 0, 0, 5_000_000, 0, 0, 0];
    const at = (share: number) =>
      stabilityScore(
        strongInput({
          weeklyIncome: salary.map((v, i) => v + (sales[i] ?? 0)),
          weeklySalaryIncome: salary,
          salaryShare: share,
          salaryPayments: [5_000_000, 5_000_000],
        }),
      );
    expect(Math.abs(at(0.509) - at(0.498))).toBeLessThan(3);
  });
});

describe("pattern score", () => {
  it("trend is the weekly regression slope as a percent of the mean", () => {
    expect(trendPercentPerWeek([100, 100, 100, 100])).toBe(0);
    // Slope 10 per week on a mean of 115 over 4 weeks.
    expect(trendPercentPerWeek([100, 110, 120, 130])).toBeCloseTo(
      (10 / 115) * 100,
      8,
    );
    expect(trendPercentPerWeek([0, 0, 0])).toBe(0);
  });

  it("combines 0.4 trend + 0.4 active days + 0.2 diversity", () => {
    // Flat trend (0% -> 60), 4 active days (50), 17.5 payers (50).
    const flat = strongInput({
      activeDaysPerWeek: new Array<number>(13).fill(4),
      uniquePayersPerMonth: 17.5,
    });
    expect(patternScore(flat)).toBeCloseTo(0.4 * 60 + 0.4 * 50 + 0.2 * 50, 8);
  });

  it("is bounded by 0 and 100", () => {
    const worst = strongInput({
      weeklyIncome: [0, 0, 0],
      activeDaysPerWeek: [0, 0, 0],
      uniquePayersPerMonth: 0,
    });
    expect(patternScore(worst)).toBe(0);
    const best = strongInput({
      weeklyIncome: [10, 20, 30, 40, 50],
      activeDaysPerWeek: [7, 7],
      uniquePayersPerMonth: 100,
    });
    expect(patternScore(best)).toBe(100);
  });
});

describe("cashflowScore", () => {
  it("scales margin 0..30% to 0..100", () => {
    const inc = 91_000_000;
    const at = (margin: number) =>
      cashflowScore(
        strongInput({
          incomeConfident: inc,
          businessExpense: Math.round(inc * (1 - margin)),
        }),
      );
    expect(at(0.3)).toBeCloseTo(100, 4);
    expect(at(0.15)).toBeCloseTo(50, 4);
    expect(at(0)).toBeCloseTo(0, 4);
  });

  it("subtracts 25 per negative month: margin 15% with one negative month is 25", () => {
    const input = strongInput({
      weeklyIncome: new Array<number>(13).fill(1_000_000),
      businessExpense: 11_050_000,
      negativeMonths: 1,
    });
    expect(cashflowScore(input)).toBeCloseTo(25, 6);
  });

  it("never goes below 0 and is 0 without income", () => {
    expect(
      cashflowScore(
        strongInput({ businessExpense: 80_000_000, negativeMonths: 3 }),
      ),
    ).toBe(0);
    expect(cashflowScore(strongInput({ weeklyIncome: [0, 0, 0] }))).toBe(0);
  });
});

describe("evidenceScore", () => {
  it("is 100 for clean, multi-source, aged evidence", () => {
    expect(evidenceScore(strongInput())).toBe(100);
  });

  it("subtracts circular 25, period gap 30 and single source 15 -> 30", () => {
    const input = strongInput({
      sourceCount: 1,
      anomalies: [
        { code: "CIRCULAR_TRANSFER", severity: "high" },
        { code: "PERIOD_GAP", severity: "high" },
      ],
    });
    expect(evidenceScore(input)).toBe(30);
  });

  it("applies each penalty from the spec", () => {
    const only = (
      code: "QRIS_MISMATCH" | "PRE_APPLICATION_SPIKE" | "BALANCE_DISCONTINUITY",
    ) =>
      evidenceScore(strongInput({ anomalies: [{ code, severity: "medium" }] }));
    expect(only("QRIS_MISMATCH")).toBe(80);
    expect(only("PRE_APPLICATION_SPIKE")).toBe(85);
    expect(only("BALANCE_DISCONTINUITY")).toBe(70);
    expect(evidenceScore(strongInput({ accountAgeMonths: 5 }))).toBe(85);
    expect(evidenceScore(strongInput({ accountAgeMonths: null }))).toBe(85);
    expect(evidenceScore(strongInput({ accountAgeMonths: 6 }))).toBe(100);
  });

  it("LOW_CONFIDENCE costs (0.8 - average) * 100", () => {
    const input = strongInput({
      avgIncomingConfidence: 0.6,
      anomalies: [{ code: "LOW_CONFIDENCE", severity: "medium" }],
    });
    expect(evidenceScore(input)).toBeCloseTo(80, 8);
  });

  it("is floored at 0", () => {
    const input = strongInput({
      sourceCount: 1,
      accountAgeMonths: null,
      anomalies: [
        { code: "CIRCULAR_TRANSFER", severity: "high" },
        { code: "PERIOD_GAP", severity: "high" },
        { code: "BALANCE_DISCONTINUITY", severity: "high" },
        { code: "QRIS_MISMATCH", severity: "medium" },
      ],
    });
    expect(evidenceScore(input)).toBe(0);
  });
});

describe("LOW_CONFIDENCE penalty uses the rounded average", () => {
  it("float drift just under 0.8 costs nothing", () => {
    const base = evidenceScore(strongInput());
    const drifted = evidenceScore(
      strongInput({
        avgIncomingConfidence: 0.7999999999999999,
        anomalies: [{ code: "LOW_CONFIDENCE", severity: "medium" }],
      }),
    );
    expect(drifted).toBe(base);
  });
});
