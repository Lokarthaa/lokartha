import { describe, expect, it } from "vitest";
import {
  daysPastDue,
  interestPart,
  loanTotals,
  monthlyInstallmentUnits,
  mulDiv,
  restructuredInstallment,
  splitRepayment,
} from "./annuity";
import { CONTRACT_INSTALLMENTS } from "./contract-installments";

const T = 1_700_000_000;
const DAY = 86_400;
const MONTH = 30 * DAY;
const DUE = 509_129_600n;
const INSTALLMENT = 63_641_200n;

describe("monthlyInstallmentUnits", () => {
  it("matches the known contract value: Rp10 juta at 12% over 12 months", () => {
    // 1% a month: Rp888.488 rounded up to whole Rupiah.
    expect(monthlyInstallmentUnits(1_000_000_000n, 1200, 12)).toBe(88_848_800n);
  });

  it("equals LoanMath.monthlyInstallment for every term from 3 to 36 months", () => {
    // Rp2 juta and Rp25 juta, at 750, 900 and 1200 bps: 204 values read from forge.
    expect(CONTRACT_INSTALLMENTS).toHaveLength(6);
    for (const [principal, apr, expected] of CONTRACT_INSTALLMENTS) {
      expect(expected).toHaveLength(34);
      for (let months = 3; months <= 36; months++) {
        expect(
          monthlyInstallmentUnits(principal, apr, months),
          `${principal} units at ${apr} bps over ${months} months`,
        ).toBe(expected[months - 3]);
      }
    }
  });

  it("covers the principal and is a multiple of 100", () => {
    for (const apr of [750, 751, 900, 1050, 1199, 1200]) {
      for (let months = 3; months <= 36; months++) {
        const inst = monthlyInstallmentUnits(333_333_333n, apr, months);
        expect(inst % 100n).toBe(0n);
        expect(inst * BigInt(months)).toBeGreaterThanOrEqual(333_333_333n);
      }
    }
  });

  it("takes the whole range of rates and terms, ends included", () => {
    expect(() => monthlyInstallmentUnits(200_000_000n, 750, 3)).not.toThrow();
    expect(() =>
      monthlyInstallmentUnits(2_500_000_000n, 1200, 36),
    ).not.toThrow();
  });

  it("throws RangeError for a term outside 3..36", () => {
    for (const months of [-1, 0, 1, 2, 37, 255, 2.5, Number.NaN]) {
      expect(() => monthlyInstallmentUnits(500_000_000n, 900, months)).toThrow(
        RangeError,
      );
    }
  });

  it("throws RangeError for a rate outside 750..1200 bps", () => {
    for (const apr of [-1, 0, 749, 1201, 3600, 900.5, Number.NaN]) {
      expect(() => monthlyInstallmentUnits(500_000_000n, apr, 8)).toThrow(
        RangeError,
      );
    }
  });

  it("throws RangeError for a negative principal", () => {
    expect(() => monthlyInstallmentUnits(-1n, 900, 8)).toThrow(RangeError);
  });
});

describe("mulDiv", () => {
  it("floors by default and ceils on request", () => {
    expect(mulDiv(7n, 3n, 2n)).toBe(10n);
    expect(mulDiv(7n, 3n, 2n, "ceil")).toBe(11n);
    expect(mulDiv(6n, 3n, 2n, "ceil")).toBe(9n);
  });

  it("throws on a zero denominator", () => {
    expect(() => mulDiv(1n, 1n, 0n)).toThrow(RangeError);
  });
});

describe("loanTotals", () => {
  it("derives installment, totalDue and totalInterest", () => {
    // Rp10 juta at 12% over 12 months.
    expect(loanTotals(1_000_000_000n, 1200, 12)).toEqual({
      installment: 88_848_800n,
      totalDue: 1_066_185_600n,
      totalInterest: 66_185_600n,
    });
  });

  it("rejects a rate or term the contract rejects", () => {
    expect(() => loanTotals(1_000_000_000n, 1201, 12)).toThrow(RangeError);
    expect(() => loanTotals(1_000_000_000n, 900, 2)).toThrow(RangeError);
  });
});

describe("daysPastDue", () => {
  // Eight monthly installments of Rp100.000 each; installment k is due at start + k * 30 days.
  const MONTHLY = 10_000_000n;
  const TOTAL = 8n * MONTHLY;

  it("is 0 until the first 30 days have passed", () => {
    expect(daysPastDue(T, TOTAL, 8, 0n, T + 7 * DAY)).toBe(0);
    expect(daysPastDue(T, TOTAL, 8, 0n, T + MONTH)).toBe(0);
  });

  it("counts whole days after the first installment", () => {
    expect(daysPastDue(T, TOTAL, 8, 0n, T + 33 * DAY)).toBe(3);
  });

  it("is 0 when the first is paid and the second is not yet due", () => {
    expect(daysPastDue(T, TOTAL, 8, MONTHLY, T + 45 * DAY)).toBe(0);
  });

  it("counts from the second installment once the first is paid", () => {
    expect(daysPastDue(T, TOTAL, 8, MONTHLY, T + 66 * DAY)).toBe(6);
  });

  it("counts the last installment at start + months * 30 days", () => {
    expect(
      daysPastDue(T, TOTAL, 8, 7n * MONTHLY, T + 8 * MONTH + 2 * DAY),
    ).toBe(2);
  });

  it("is 0 when fully paid", () => {
    expect(daysPastDue(T, TOTAL, 8, TOTAL, T + 9999 * DAY)).toBe(0);
  });

  it("is 0 for a zero due amount", () => {
    expect(daysPastDue(T, 0n, 0, 0n, T + 999 * DAY)).toBe(0);
  });

  it("truncates partial days", () => {
    expect(daysPastDue(T, TOTAL, 8, 0n, T + MONTH + DAY - 1)).toBe(0);
    expect(daysPastDue(T, TOTAL, 8, 0n, T + MONTH + DAY)).toBe(1);
  });

  it("throws RangeError for zero months with an amount due", () => {
    expect(() => daysPastDue(T, TOTAL, 0, 0n, T + 40 * DAY)).toThrow(
      RangeError,
    );
  });
});

describe("interestPart", () => {
  it("matches the contract reference", () => {
    expect(interestPart(INSTALLMENT, 9_129_600n, DUE)).toBe(1_141_200n);
  });

  it("is zero for zero interest", () => {
    expect(interestPart(123_456n, 0n, 1_000_000n)).toBe(0n);
  });
});

describe("splitRepayment", () => {
  const fresh = {
    principal: 500_000_000n,
    totalDue: DUE,
    totalInterest: 9_129_600n,
    paid: 0n,
    principalRepaid: 0n,
  };

  it("splits a first installment pro rata", () => {
    expect(splitRepayment(fresh, INSTALLMENT)).toEqual({
      principalPart: 62_500_000n,
      interestPart: 1_141_200n,
    });
  });

  it("eight installments sum to the total interest and clear the principal", () => {
    let state = { ...fresh };
    let interest = 0n;
    let principal = 0n;
    for (let i = 0; i < 8; i++) {
      const part = splitRepayment(state, INSTALLMENT);
      interest += part.interestPart;
      principal += part.principalPart;
      state = {
        ...state,
        paid: state.paid + INSTALLMENT,
        principalRepaid: state.principalRepaid + part.principalPart,
      };
    }
    expect(interest).toBe(9_129_600n);
    expect(principal).toBe(500_000_000n);
    expect(state.paid).toBe(DUE);
  });

  it("a settling payment closes the remaining principal", () => {
    const state = {
      ...fresh,
      paid: DUE - 1_000n,
      principalRepaid: 500_000_000n - 600n,
    };
    expect(splitRepayment(state, 1_000n)).toEqual({
      principalPart: 600n,
      interestPart: 400n,
    });
  });

  it("rejects an inconsistent state where settling would underflow", () => {
    const state = { ...fresh, paid: DUE - 100n, principalRepaid: 499_999_000n };
    expect(() => splitRepayment(state, 100n)).toThrow(RangeError);
  });

  it("caps the principal part at the remaining principal", () => {
    const state = {
      ...fresh,
      paid: 400_000_000n,
      principalRepaid: 499_999_900n,
    };
    const part = splitRepayment(state, 1_000n);
    expect(part.principalPart).toBe(100n);
    expect(part.interestPart).toBe(900n);
  });

  it("throws RangeError for zero or excess amounts", () => {
    expect(() => splitRepayment(fresh, 0n)).toThrow(RangeError);
    expect(() => splitRepayment(fresh, DUE + 1n)).toThrow(RangeError);
  });
});

describe("restructuredInstallment", () => {
  it("is ceil(remaining / months) rounded up to a multiple of 100", () => {
    expect(restructuredInstallment(400_000_000n, 8)).toBe(50_000_000n);
    expect(restructuredInstallment(100_000_001n, 3)).toBe(33_333_400n);
    expect(restructuredInstallment(1_000n, 7)).toBe(200n);
  });

  it("throws RangeError for a term outside 3..36", () => {
    expect(() => restructuredInstallment(1_000n, 2)).toThrow(RangeError);
    expect(() => restructuredInstallment(1_000n, 37)).toThrow(RangeError);
  });
});
