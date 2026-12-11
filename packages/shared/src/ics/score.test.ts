import { describe, expect, it } from "vitest";
import { monthlyInstallmentUnits } from "../economics";
import {
  APPLICANT,
  buildStatement,
  healthyQris,
  healthySpecs,
} from "../features/extractor-fixtures";
import { RuleBasedExtractor } from "../features/rule-based";
import {
  EXTRACTOR_RULES_HASH,
  EXTRACTOR_RULES_VERSION,
} from "../features/rules";
import { toUnits } from "../money";
import { strongInput } from "./fixtures";
import { ICS_RULES_HASH, ICS_RULES_VERSION } from "./rules";
import { gradeForScore, scoreIcs, toIcsInput } from "./score";
import type { IcsInput } from "./types";

const APR = { A: 900, B: 1050, C: 1200 };

describe("gradeForScore", () => {
  it("uses the thresholds 80 / 65 / 50", () => {
    expect(gradeForScore(80)).toBe("A");
    expect(gradeForScore(79)).toBe("B");
    expect(gradeForScore(65)).toBe("B");
    expect(gradeForScore(64)).toBe("C");
    expect(gradeForScore(50)).toBe("C");
    expect(gradeForScore(49)).toBe("D");
  });
});

describe("scoreIcs", () => {
  it("scores a strong applicant A with limit, term and rules version", () => {
    const r = scoreIcs(strongInput());
    // Flat trend scores 60, so pattern = 84 and the total is 97.6.
    expect(r.score).toBe(98);
    expect(r.grade).toBe("A");
    expect(r.recommendation).toBe("approve");
    expect(r.rulesVersion).toBe(ICS_RULES_VERSION);
    expect(r.needsManualReview).toBe(false);
    // 91M confident income -> 30M per month lower bound; A = 35% = 10.5M.
    expect(r.confidenceBand).toEqual({
      lower: 30_000_000,
      upper: 30_000_000,
      label: "tinggi",
    });
    expect(r.limit).toBe(10_500_000);
    expect(r.limit % 100_000).toBe(0);
    expect(r.recommendedMonths).toBeGreaterThanOrEqual(3);
    expect(r.recommendedMonths).toBeLessThanOrEqual(36);
  });

  it("picks the smallest term whose installment fits 30% of monthly net", () => {
    const input = strongInput();
    const r = scoreIcs(input);
    // Net over the 91-day window, scaled to a 30-day month like the confidence band.
    const net = Math.floor(((91_000_000 - 40_000_000) * 30) / 91);
    const cap = (toUnits(net) * 30n) / 100n;
    const fits = (t: number): boolean =>
      monthlyInstallmentUnits(toUnits(r.limit), APR.A, t) <= cap;
    expect(fits(r.recommendedMonths)).toBe(true);
    if (r.recommendedMonths > 3)
      expect(fits(r.recommendedMonths - 1)).toBe(false);
  });

  it("uses the grade APR from options", () => {
    const loose = scoreIcs(strongInput({ businessExpense: 89_000_000 }), {
      aprBpsByGrade: { A: 750, B: 750, C: 750 },
    });
    const dear = scoreIcs(strongInput({ businessExpense: 89_000_000 }), {
      aprBpsByGrade: { A: 1200, B: 1200, C: 1200 },
    });
    expect(loose.limit).toBeGreaterThan(dear.limit);
  });

  it("lowers the limit when even 36 months do not fit", () => {
    // Net (91M - 89M) = 2M over the window: 659k a month, cap 198k a month.
    const r = scoreIcs(strongInput({ businessExpense: 89_000_000 }));
    expect(r.grade).toBe("B");
    expect(r.limit).toBeLessThan(7_500_000);
    expect(r.limit).toBeGreaterThanOrEqual(2_000_000);
    expect(r.limit % 100_000).toBe(0);
    const cap = (toUnits(Math.floor((2_000_000 * 30) / 91)) * 30n) / 100n;
    expect(
      monthlyInstallmentUnits(toUnits(r.limit), APR.B, r.recommendedMonths),
    ).toBeLessThanOrEqual(cap);
    // One more step of Rp100.000 would not fit even at 36 months.
    expect(
      monthlyInstallmentUnits(toUnits(r.limit + 100_000), APR.B, 36),
    ).toBeGreaterThan(cap);
    expect(r.reasons.map((x) => x.code)).toContain("LIMIT_REDUCED_BY_CASHFLOW");
  });

  it("rejects with LIMIT_BELOW_MINIMUM when the reduced limit is under Rp2 juta", () => {
    // Net (91M - 90,5M) = 500k over the window: 165k a month, cap 49k a month.
    const r = scoreIcs(strongInput({ businessExpense: 90_500_000 }));
    expect(r.grade).not.toBe("D");
    expect(r.limit).toBe(0);
    expect(r.recommendedMonths).toBe(0);
    expect(r.recommendation).toBe("reject");
    expect(r.reasons.map((x) => x.code)).toContain("LIMIT_BELOW_MINIMUM");
  });

  it("subtracts other debits from the monthly net lower bound", () => {
    const a = scoreIcs(strongInput({ businessExpense: 80_000_000 }));
    const b = scoreIcs(
      strongInput({ businessExpense: 80_000_000, otherDebits: 9_000_000 }),
    );
    expect(b.limit).toBeLessThan(a.limit);
  });

  it("caps the limit at Rp25 juta", () => {
    const r = scoreIcs(
      strongInput({
        incomeConfident: 910_000_000,
        incomeAll: 910_000_000,
        businessExpense: 100_000_000,
        weeklyIncome: new Array<number>(13).fill(70_000_000),
      }),
    );
    expect(r.limit).toBe(25_000_000);
  });

  it("grades a blocking anomaly D with zero limit", () => {
    const r = scoreIcs(
      strongInput({
        anomalies: [{ code: "ACCOUNT_NAME_MISMATCH", severity: "blocking" }],
      }),
    );
    expect(r.grade).toBe("D");
    expect(r.limit).toBe(0);
    expect(r.recommendedMonths).toBe(0);
    expect(r.recommendation).toBe("reject");
    expect(r.needsManualReview).toBe(true);
    const codes = r.reasons.map((x) => x.code);
    expect(codes).toContain("ACCOUNT_NAME_MISMATCH");
    expect(codes).toContain("GRADE_D_BLOCKED");
  });

  it("caps CIRCULAR_TRANSFER at grade C even with a high score", () => {
    const r = scoreIcs(
      strongInput({
        anomalies: [{ code: "CIRCULAR_TRANSFER", severity: "high" }],
      }),
    );
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.grade).toBe("C");
    expect(r.recommendation).toBe("joint_liability_or_resurvey");
    expect(r.needsManualReview).toBe(true);
    expect(r.reasons.map((x) => x.code)).toContain("GRADE_CAPPED_BY_ANOMALY");
    // C = 15% of the 30M lower bound.
    expect(r.limit).toBeLessThanOrEqual(4_500_000);
  });

  it("maps grade B to approve_with_second_source", () => {
    const r = scoreIcs(
      strongInput({
        weeklyIncome: [5, 6, 7, 8, 9, 4, 5, 6, 7, 8, 9, 10, 6].map(
          (m) => m * 1_000_000,
        ),
        incomeConfident: 70_000_000,
        businessExpense: 60_000_000,
        sourceCount: 1,
        accountAgeMonths: 3,
        negativeMonths: 1,
        anomalies: [{ code: "PERIOD_GAP", severity: "high" }],
      }),
    );
    expect(r.score).toBe(76);
    expect(r.grade).toBe("B");
    expect(r.recommendation).toBe("approve_with_second_source");
  });

  it("returns D without NaN for zero income", () => {
    const r = scoreIcs(
      strongInput({
        weeklyIncome: new Array<number>(13).fill(0),
        monthlyIncome: [0, 0, 0],
        incomeConfident: 0,
        incomeAll: 0,
        businessExpense: 0,
        uniquePayersPerMonth: 0,
      }),
    );
    expect(r.grade).toBe("D");
    expect(r.limit).toBe(0);
    expect(r.recommendedMonths).toBe(0);
    expect(Number.isNaN(r.score)).toBe(false);
    for (const v of Object.values(r.subscores))
      expect(Number.isNaN(v)).toBe(false);
    expect(r.confidenceBand.label).toBe("rendah");
    expect(r.confidenceBand.lower).toBe(0);
    expect(r.reasons.map((x) => x.code)).toContain("NO_INCOME");
  });

  it("derives the confidence band label from the lower/upper ratio", () => {
    const band = (confident: number, all: number) =>
      scoreIcs(strongInput({ incomeConfident: confident, incomeAll: all }))
        .confidenceBand;
    expect(band(91_000_000, 91_000_000).label).toBe("tinggi");
    expect(band(82_000_000, 91_000_000).label).toBe("tinggi"); // 0.901
    expect(band(70_000_000, 91_000_000).label).toBe("sedang"); // 0.769
    expect(band(60_000_000, 91_000_000).label).toBe("rendah");
    expect(band(60_000_000, 91_000_000).upper).toBe(30_000_000);
    expect(band(60_000_000, 91_000_000).lower).toBe(19_780_219);
  });

  it("flags manual review for LOW_CONFIDENCE and high anomalies only", () => {
    const flag = (
      code: IcsInput["anomalies"][number]["code"],
      severity: "high" | "medium",
    ) =>
      scoreIcs(strongInput({ anomalies: [{ code, severity }] }))
        .needsManualReview;
    expect(flag("LOW_CONFIDENCE", "medium")).toBe(true);
    expect(flag("QRIS_MISMATCH", "medium")).toBe(false);
    expect(flag("PERIOD_GAP", "high")).toBe(true);
  });

  it("gives every reason a code, number/string params and an Indonesian message", () => {
    const r = scoreIcs(
      strongInput({
        sourceCount: 1,
        accountAgeMonths: null,
        negativeMonths: 1,
        businessExpense: 84_000_000,
        anomalies: [
          { code: "ACCOUNT_NAME_MISMATCH", severity: "blocking" },
          { code: "ACCOUNT_REUSED", severity: "blocking" },
          { code: "CIRCULAR_TRANSFER", severity: "high" },
          { code: "PRE_APPLICATION_SPIKE", severity: "medium" },
          { code: "PERIOD_GAP", severity: "high" },
          { code: "BALANCE_DISCONTINUITY", severity: "high" },
          { code: "QRIS_MISMATCH", severity: "medium" },
          { code: "LOW_CONFIDENCE", severity: "medium" },
        ],
      }),
    );
    expect(r.reasons.length).toBeGreaterThan(8);
    for (const reason of r.reasons) {
      expect(reason.code).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(reason.message.length).toBeGreaterThan(0);
      for (const v of Object.values(reason.params)) {
        expect(["string", "number"]).toContain(typeof v);
      }
    }
  });

  it("is deterministic and free of undefined/NaN (hashable)", () => {
    const a = scoreIcs(strongInput());
    const b = scoreIcs(strongInput());
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toContain("null");
  });
});

describe("toIcsInput", () => {
  const extractor = new RuleBasedExtractor();
  const features = extractor.extract({
    statement: buildStatement(healthySpecs()),
    qris: healthyQris(),
    applicant: APPLICANT,
  });

  it("projects only what scoring needs", () => {
    const input = toIcsInput(features);
    expect(Object.keys(input).sort()).toEqual(
      [
        "accountAgeMonths",
        "activeDaysPerWeek",
        "anomalies",
        "avgIncomingConfidence",
        "businessExpense",
        "extractorHash",
        "extractorVersion",
        "incomeAll",
        "incomeConfident",
        "monthlyIncome",
        "negativeMonths",
        "otherDebits",
        "salaryPayments",
        "salaryShare",
        "sourceCount",
        "uniquePayersPerMonth",
        "weeklyIncome",
        "weeklySalaryIncome",
      ].sort(),
    );
    for (const a of input.anomalies) {
      expect(Object.keys(a).sort()).toEqual(["code", "severity"]);
    }
  });

  it("does not alias the extractor arrays", () => {
    const input = toIcsInput(features);
    expect(input.weeklyIncome).toEqual(features.inferred.weeklyIncome);
    expect(input.weeklyIncome).not.toBe(features.inferred.weeklyIncome);
  });

  it("echoes the rule versions and hashes that produced the result", () => {
    const r = scoreIcs(toIcsInput(features));
    expect(r.versions).toStrictEqual({
      rules: ICS_RULES_VERSION,
      rulesHash: ICS_RULES_HASH,
      extractor: EXTRACTOR_RULES_VERSION,
      extractorHash: EXTRACTOR_RULES_HASH,
    });
  });

  it("echoes the APR table it used, default or supplied", () => {
    const input = toIcsInput(features);
    expect(scoreIcs(input).aprBpsByGrade).toStrictEqual({
      A: 900,
      B: 1050,
      C: 1200,
    });
    const custom = { A: 800, B: 1100, C: 1200 };
    const r = scoreIcs(input, { aprBpsByGrade: custom });
    expect(r.aprBpsByGrade).toStrictEqual(custom);
    expect(r.aprBpsByGrade).not.toBe(custom);
  });

  it("scores a healthy extractor output", () => {
    const r = scoreIcs(toIcsInput(features));
    expect(Number.isNaN(r.score)).toBe(false);
    expect(r.rulesVersion).toBe("ics-1.2.0");
  });
});
