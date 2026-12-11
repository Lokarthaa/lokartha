import type { IdebFacility } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { computeDsr, monthlyInstallments } from "./credit-review";

function facility(overrides: Partial<IdebFacility> = {}): IdebFacility {
  return {
    lender: "BANK UJI TIRUAN",
    type: "kredit_modal_kerja",
    outstanding: 12_000_000,
    collectibility: 1,
    daysPastDue: 0,
    ...overrides,
  };
}

const base = {
  facilities: [facility()],
  loanDebitsInWindow: 0,
  newMonthlyInstallment: 1_733_334,
  monthlyIncomeLower: 8_000_000,
  limitBps: 3500,
};

describe("computeDsr", () => {
  it("adds existing and new installments and rounds up to basis points", () => {
    expect(monthlyInstallments(base)).toEqual({
      existingMonthly: 1_000_000,
      newMonthly: 1_733_334,
    });
    // The new installment is monthly now: it is taken as given, never rescaled.
    expect(
      monthlyInstallments({ ...base, newMonthlyInstallment: 400_000 }),
    ).toEqual({
      existingMonthly: 1_000_000,
      newMonthly: 400_000,
    });
    expect(computeDsr(base)).toEqual({ dsrBps: 3417, flags: [] });
  });

  it("flags an active facility with collectibility 3 or worse", () => {
    for (const collectibility of [3, 4, 5] as const) {
      const result = computeDsr({
        ...base,
        facilities: [facility({ collectibility })],
      });
      expect(result.flags).toEqual(["COLLECTIBILITY_3_PLUS_ACTIVE"]);
    }
  });

  it("does not count a settled facility as active", () => {
    const result = computeDsr({
      ...base,
      facilities: [facility({ collectibility: 5, outstanding: 0 })],
    });
    expect(result).toEqual({ dsrBps: 2167, flags: [] });
  });

  it("flags DSR above the limit and not at the limit", () => {
    expect(computeDsr({ ...base, limitBps: 3416 }).flags).toEqual([
      "DSR_ABOVE_LIMIT",
    ]);
    expect(computeDsr({ ...base, limitBps: 3417 }).flags).toEqual([]);
  });

  it("answers 10000 bps and DSR_ABOVE_LIMIT when income is 0", () => {
    expect(computeDsr({ ...base, monthlyIncomeLower: 0 })).toEqual({
      dsrBps: 10_000,
      flags: ["DSR_ABOVE_LIMIT"],
    });
  });

  it("uses the larger of facility installments and observed loan debits", () => {
    const loans = { ...base, facilities: [], loanDebitsInWindow: 9_100_000 };
    // 9,100,000 * 30 / 91 = 3,000,000 a month.
    expect(monthlyInstallments(loans).existingMonthly).toBe(3_000_000);
    const both = { ...base, loanDebitsInWindow: 91_000 };
    expect(monthlyInstallments(both).existingMonthly).toBe(1_000_000);
  });

  it("rounds each monthly installment up to a whole rupiah", () => {
    const odd = {
      ...base,
      facilities: [facility({ outstanding: 1_000_001 })],
      loanDebitsInWindow: 1,
    };
    // 1,000,001 / 12 = 83,333.4...; 30 / 91 rounds up to 1.
    expect(monthlyInstallments(odd).existingMonthly).toBe(83_334);
  });

  it("has no existing installment without facilities or loan debits", () => {
    expect(
      monthlyInstallments({ ...base, facilities: [] }).existingMonthly,
    ).toBe(0);
  });
});
