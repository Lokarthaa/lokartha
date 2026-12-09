import { describe, expect, it } from "vitest";
import {
  buildSchedule,
  escalationLevel,
  firstLossThreshold,
  seniorEntitlement,
  sizeFinancing,
  splitTranches,
  waterfall,
} from "./math";

describe("buildSchedule", () => {
  it("repays a monthly loan in full with interest at the monthly rate", () => {
    const rows = buildSchedule({
      principal: 5_000_000,
      aprBps: 900,
      termMonths: 6,
      repayment: "monthly",
      startDate: "2026-01-01",
    });
    expect(rows).toHaveLength(6);
    expect(rows.reduce((sum, row) => sum + row.principal, 0)).toBe(5_000_000);
    expect(rows.every((row) => row.interest >= 0)).toBe(true);
    // 9% a year is 0,75% a month on the full principal.
    expect(rows[0]?.interest).toBe(Math.round(5_000_000 * 0.0075));
  });

  it("falls due every 30 days from the start, like the contract", () => {
    const rows = buildSchedule({
      principal: 6_000_000,
      aprBps: 1_200,
      termMonths: 6,
      repayment: "monthly",
      startDate: "2026-01-01",
    });
    expect(rows.map((row) => row.dueDate)).toEqual([
      "2026-01-31",
      "2026-03-02",
      "2026-04-01",
      "2026-05-01",
      "2026-05-31",
      "2026-06-30",
    ]);
  });

  it("takes the whole range of terms and no other", () => {
    for (const termMonths of [3, 36]) {
      const rows = buildSchedule({
        principal: 2_000_000,
        aprBps: 750,
        termMonths,
        repayment: "monthly",
        startDate: "2026-01-01",
      });
      expect(rows).toHaveLength(termMonths);
    }
    for (const termMonths of [0, 2, 37, 3.5]) {
      expect(() =>
        buildSchedule({
          principal: 2_000_000,
          aprBps: 900,
          termMonths,
          repayment: "monthly",
          startDate: "2026-01-01",
        }),
      ).toThrow(RangeError);
    }
  });

  it("charges simple interest once for a bullet loan", () => {
    const [row, ...rest] = buildSchedule({
      principal: 56_000_000,
      aprBps: 1_200,
      tenorDays: 60,
      repayment: "bullet",
      startDate: "2026-01-01",
    });
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      dueDate: "2026-03-02",
      principal: 56_000_000,
      interest: Math.round((56_000_000 * 0.12 * 60) / 365),
    });
  });

  it("waives interest on the first installments when reconditioned", () => {
    const rows = buildSchedule({
      principal: 2_000_000,
      aprBps: 1_050,
      termMonths: 4,
      repayment: "monthly",
      startDate: "2026-01-01",
      waiveInterestFirst: 2,
    });
    expect(rows[0]?.interest).toBe(0);
    expect(rows[1]?.interest).toBe(0);
    expect(rows[2]?.interest).toBeGreaterThan(0);
  });
});

describe("sizeFinancing", () => {
  it("caps a micro loan at the grade's share of monthly revenue", () => {
    expect(
      sizeFinancing({
        segment: "micro",
        grade: "A",
        requested: 10_000_000,
        monthlyRevenue: 18_000_000,
      }),
    ).toEqual({
      creditLine: 6_300_000,
      principal: 6_300_000,
      aprBps: 900,
      blocker: null,
    });
  });

  it("advances 70% of a small-segment invoice", () => {
    const sizing = sizeFinancing({
      segment: "small",
      grade: "B",
      requested: 80_000_000,
      monthlyRevenue: 0,
      invoiceAmount: 80_000_000,
    });
    expect(sizing.principal).toBe(56_000_000);
  });

  it("flags a line below the segment minimum", () => {
    expect(
      sizeFinancing({
        segment: "micro",
        grade: "C",
        requested: 5_000_000,
        monthlyRevenue: 4_000_000,
      }).blocker,
    ).toBe("BELOW_SEGMENT_MINIMUM");
  });
});

describe("tranches and waterfall", () => {
  it("splits 20/80 and serves the senior first", () => {
    const { junior, senior } = splitTranches(5_000_000, 2_000);
    expect({ junior, senior }).toEqual({
      junior: 1_000_000,
      senior: 4_000_000,
    });
    const owed = seniorEntitlement(senior, 700, 365);
    expect(owed).toBe(4_280_000);
    expect(waterfall(3_000_000, owed, 0)).toEqual({
      senior: 3_000_000,
      junior: 0,
    });
    expect(waterfall(2_000_000, owed, 3_000_000)).toEqual({
      senior: 1_280_000,
      junior: 720_000,
    });
  });

  it("computes the first-loss threshold of §5.3", () => {
    const threshold = firstLossThreshold({
      total: 100,
      senior: 80,
      seniorRateBps: 700,
      borrowerRateBps: 1_000,
    });
    expect(threshold).toBeCloseTo(1 - (80 * 1.07) / 110, 10);
  });
});

describe("escalationLevel", () => {
  it("maps days past due to the four levels of §7.2", () => {
    expect([0, 1, 7, 8, 30, 31, 90, 91].map(escalationLevel)).toEqual([
      0, 1, 1, 2, 2, 3, 3, 4,
    ]);
  });
});
