import { LENDER_APR_BPS, loanTotals, toUnits } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import {
  lendersDueRupiah,
  monthlySchedule,
  monthsOf,
  quoteSchedule,
} from "./direct-terms";

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

describe("the months of a loan", () => {
  it("is the term in months for a cash-flow loan paid every 30 days", () => {
    expect(
      monthsOf({ product: "cashflow", tenorDays: 750, installmentDays: 30 }),
    ).toBe(25);
    expect(
      monthsOf({ product: "cashflow", tenorDays: 90, installmentDays: 30 }),
    ).toBe(3);
  });

  it("is null for an older weekly loan, an invoice or a term off the whole months", () => {
    expect(
      monthsOf({ product: "cashflow", tenorDays: 28, installmentDays: 7 }),
    ).toBeNull();
    expect(
      monthsOf({ product: "cashflow", tenorDays: 85, installmentDays: 30 }),
    ).toBeNull();
    expect(
      monthsOf({ product: "invoice", tenorDays: 90, installmentDays: 30 }),
    ).toBeNull();
    expect(
      monthsOf({ product: "cashflow", tenorDays: 60, installmentDays: 30 }),
    ).toBeNull();
  });
});

describe("a monthly schedule in whole Rupiah", () => {
  const cases: Array<[number, number, number]> = [
    [2_000_000, 750, 3],
    [5_000_000, 900, 12],
    [7_350_000, 1_200, 7],
    [25_000_000, 750, 25],
    [25_000_000, 1_200, 36],
    [2_123_400, 987, 36],
    [13_333_300, 1_111, 29],
  ];

  it.each(cases)(
    "adds up exactly to the contract's total due (%i at %i bps over %i months)",
    (principal, aprBps, months) => {
      const rows = monthlySchedule(principal, aprBps, months, "2026-12-10");
      const { totalDue } = loanTotals(toUnits(principal), aprBps, months);
      expect(rows).toHaveLength(months);
      for (const row of rows) {
        expect(Number.isInteger(row.principal)).toBe(true);
        expect(Number.isInteger(row.interest)).toBe(true);
        expect(row.principal).toBeGreaterThanOrEqual(0);
        expect(row.interest).toBeGreaterThanOrEqual(0);
      }
      expect(sum(rows.map((row) => row.principal + row.interest)) * 100).toBe(
        Number(totalDue),
      );
      expect(sum(rows.map((row) => row.principal))).toBe(principal);
    },
  );

  it("falls due every 30 days from the start", () => {
    const rows = monthlySchedule(5_000_000, 900, 4, "2026-12-10");
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(rows.map((row) => row.dueDate)).toEqual([
      "2027-01-09",
      "2027-02-08",
      "2027-03-10",
      "2027-04-09",
    ]);
  });

  it("owes the same each month", () => {
    const rows = monthlySchedule(5_000_000, 900, 12, "2026-12-10");
    const amounts = rows.map((row) => row.principal + row.interest);
    expect(new Set(amounts).size).toBe(1);
  });
});

describe("a quote before the rate is set", () => {
  it("is worked out at the highest rate a lender may set", () => {
    const quote = quoteSchedule(5_000_000, 12, "2026-12-10", null);
    const top = monthlySchedule(
      5_000_000,
      LENDER_APR_BPS.max,
      12,
      "2026-12-10",
    );
    expect(quote).toEqual(top);
  });

  it("is empty for a loan with no principal or no whole-month term", () => {
    expect(quoteSchedule(0, 12, "2026-12-10", null)).toEqual([]);
    expect(quoteSchedule(5_000_000, null, "2026-12-10", null)).toEqual([]);
  });
});

describe("what lenders are owed", () => {
  it("is the total due less the platform's part of the interest, rounded to the unit like the book", () => {
    const principal = 5_000_000;
    const aprBps = 900;
    const months = 12;
    const { totalDue } = loanTotals(toUnits(principal), aprBps, months);
    const interestUnits = totalDue - toUnits(principal);
    const platform =
      (interestUnits * 150n + BigInt(aprBps) / 2n) / BigInt(aprBps);
    const exact = totalDue - platform;
    const rows = monthlySchedule(principal, aprBps, months, "2026-12-10");
    const interest = sum(rows.map((row) => row.interest));
    // Never more than the book pays, and within one Rupiah of it.
    expect(lendersDueRupiah(principal, interest, aprBps)).toBe(
      Number(exact / 100n),
    );
    expect(
      Number(exact) / 100 - lendersDueRupiah(principal, interest, aprBps),
    ).toBeLessThan(1);
  });
});
