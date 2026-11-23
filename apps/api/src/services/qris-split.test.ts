import { PERSONA_CATALOG } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import {
  dailyQrisMean,
  QRIS_NOISE,
  qrisSalesFor,
  splitCut,
  weekShortfall,
} from "./qris-split";

const LOAN = `0x${"ab".repeat(32)}` as const;
const OTHER = `0x${"cd".repeat(32)}` as const;
const WEEK_S = 604_800n;

function dayAt(offset: number): string {
  return new Date(Date.UTC(2026, 10, 1) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

describe("qrisSalesFor", () => {
  it("is the same for the same loan and day, and differs across them", () => {
    expect(qrisSalesFor(LOAN, "2026-11-01")).toBe(
      qrisSalesFor(LOAN, "2026-11-01"),
    );
    const week = Array.from({ length: 14 }, (_, i) =>
      qrisSalesFor(LOAN, dayAt(i)),
    );
    expect(new Set(week).size).toBeGreaterThan(10);
    expect(week).not.toEqual(
      Array.from({ length: 14 }, (_, i) => qrisSalesFor(OTHER, dayAt(i))),
    );
  });

  it("is whole rupiah within the noise around the persona's daily mean", () => {
    const mean = dailyQrisMean();
    for (let i = 0; i < 400; i++) {
      const sales = qrisSalesFor(LOAN, dayAt(i));
      expect(Number.isSafeInteger(sales)).toBe(true);
      expect(sales).toBeGreaterThanOrEqual(Math.floor(mean * (1 - QRIS_NOISE)));
      expect(sales).toBeLessThanOrEqual(Math.ceil(mean * (1 + QRIS_NOISE)));
    }
  });

  it("averages the persona's weekly QRIS turnover divided by seven", () => {
    // The catalog's own figures: the weekly sales that go through QRIS.
    const { weeklySales, qrisShare } = PERSONA_CATALOG.warung_qris_lancar.sales;
    const expected = (weeklySales * qrisShare) / 7;
    expect(expected).toBeGreaterThan(1_000_000);

    const days = 2_000;
    let sum = 0;
    for (let i = 0; i < days; i++) sum += qrisSalesFor(LOAN, dayAt(i));
    expect(Math.abs(sum / days / expected - 1)).toBeLessThan(0.1);
  });
});

describe("weekShortfall", () => {
  const loan = {
    weeklyInstallment: 27_500_000n,
    scheduleStart: 1_000n,
    scheduleWeeks: 8,
    paidSinceSchedule: 0n,
  };

  it("is the installments of the weeks begun, less what was paid, in rupiah", () => {
    expect(weekShortfall(loan, 1_000n + 100n)).toBe(275_000);
    expect(weekShortfall(loan, 1_000n + WEEK_S)).toBe(275_000);
    expect(weekShortfall(loan, 1_000n + WEEK_S + 1n)).toBe(550_000);
    expect(
      weekShortfall({ ...loan, paidSinceSchedule: 10_000_000n }, 1_000n + 5n),
    ).toBe(175_000);
  });

  it("counts the first week before the schedule starts, and stops at its last", () => {
    expect(weekShortfall(loan, 0n)).toBe(275_000);
    expect(weekShortfall(loan, 1_000n + 50n * WEEK_S)).toBe(8 * 275_000);
  });

  it("is never negative", () => {
    expect(
      weekShortfall({ ...loan, paidSinceSchedule: 99_000_000n }, 1_000n),
    ).toBe(0);
  });
});

describe("splitCut", () => {
  it("takes the share of the sales, rounded down", () => {
    expect(
      splitCut({
        gross: 1_234_567,
        bps: 1000,
        shortfall: 10 ** 9,
        due: 10 ** 9,
      }),
    ).toBe(123_456);
  });

  it("is capped by the week's shortfall and by what is still due", () => {
    const base = { gross: 1_000_000, bps: 1000 };
    expect(splitCut({ ...base, shortfall: 40_000, due: 500_000 })).toBe(40_000);
    expect(splitCut({ ...base, shortfall: 400_000, due: 7_000 })).toBe(7_000);
    expect(splitCut({ ...base, shortfall: 0, due: 500_000 })).toBe(0);
    expect(splitCut({ ...base, shortfall: -5, due: -5 })).toBe(0);
    expect(splitCut({ gross: 0, bps: 1000, shortfall: 9, due: 9 })).toBe(0);
  });
});
