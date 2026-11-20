import { describe, expect, it } from "vitest";
import {
  daysPastDue,
  interestPart,
  loanTotals,
  mulDiv,
  restructuredInstallment,
  splitRepayment,
  weeklyInstallmentUnits,
} from "./annuity";

const T = 1_700_000_000;
const DAY = 86_400;
const DUE = 509_129_600n;
const INSTALLMENT = 63_641_200n;

describe("weeklyInstallmentUnits", () => {
  it.each([
    [500_000_000n, 2100, 8, 63_641_200n],
    [200_000_000n, 1800, 2, 100_519_600n],
    [2_500_000_000n, 2400, 12, 214_636_100n],
    [500_000_000n, 0, 8, 62_500_000n],
    [1_200_000_000n, 1800, 12, 102_264_300n],
    [1_000_000_000n, 2100, 4, 252_529_200n],
  ])("matches the contract vector %s/%i/%i", (p, apr, weeks, expected) => {
    expect(weeklyInstallmentUnits(p, apr, weeks)).toBe(expected);
  });

  it("rounds a zero-APR installment up to whole rupiah", () => {
    expect(weeklyInstallmentUnits(200_000_001n, 0, 3)).toBe(66_666_700n);
  });

  it("does not throw at the maximum APR", () => {
    expect(() =>
      weeklyInstallmentUnits(2_500_000_000n, 3600, 12),
    ).not.toThrow();
    expect(() => weeklyInstallmentUnits(200_000_000n, 3600, 2)).not.toThrow();
  });

  it("covers the principal and is a multiple of 100", () => {
    for (const apr of [0, 1, 1800, 2100, 3600]) {
      for (let weeks = 2; weeks <= 12; weeks++) {
        const inst = weeklyInstallmentUnits(333_333_333n, apr, weeks);
        expect(inst % 100n).toBe(0n);
        expect(inst * BigInt(weeks)).toBeGreaterThanOrEqual(333_333_333n);
      }
    }
  });

  it("throws RangeError for a term outside 2..12", () => {
    expect(() => weeklyInstallmentUnits(500_000_000n, 2100, 1)).toThrow(
      RangeError,
    );
    expect(() => weeklyInstallmentUnits(500_000_000n, 2100, 13)).toThrow(
      RangeError,
    );
    expect(() => weeklyInstallmentUnits(500_000_000n, 0, 0)).toThrow(
      RangeError,
    );
    expect(() => weeklyInstallmentUnits(500_000_000n, 2100, 2.5)).toThrow(
      RangeError,
    );
  });

  it("throws RangeError for an APR above 3600 bps", () => {
    expect(() => weeklyInstallmentUnits(500_000_000n, 3601, 8)).toThrow(
      RangeError,
    );
    expect(() => weeklyInstallmentUnits(500_000_000n, -1, 8)).toThrow(
      RangeError,
    );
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
    expect(loanTotals(500_000_000n, 2100, 8)).toEqual({
      installment: 63_641_200n,
      totalDue: 509_129_600n,
      totalInterest: 9_129_600n,
    });
  });
});

describe("daysPastDue", () => {
  it("is 0 before the first installment is due", () => {
    expect(daysPastDue(T, DUE, 8, 0n, T + 7 * DAY)).toBe(0);
  });

  it("counts whole days after the first installment", () => {
    expect(daysPastDue(T, DUE, 8, 0n, T + 10 * DAY)).toBe(3);
  });

  it("is 0 when the first is paid and the second is not yet due", () => {
    expect(daysPastDue(T, DUE, 8, INSTALLMENT, T + 10 * DAY)).toBe(0);
  });

  it("counts from the second installment once the first is paid", () => {
    expect(daysPastDue(T, DUE, 8, INSTALLMENT, T + 20 * DAY)).toBe(6);
  });

  it("is 0 when fully paid", () => {
    expect(daysPastDue(T, DUE, 8, DUE, T + 999 * DAY)).toBe(0);
  });

  it("is 0 for a zero due amount", () => {
    expect(daysPastDue(T, 0n, 0, 0n, T + 999 * DAY)).toBe(0);
  });

  it("truncates partial days", () => {
    expect(daysPastDue(T, DUE, 8, 0n, T + 7 * DAY + DAY - 1)).toBe(0);
    expect(daysPastDue(T, DUE, 8, 0n, T + 8 * DAY)).toBe(1);
  });

  it("throws RangeError for zero weeks with an amount due", () => {
    expect(() => daysPastDue(T, DUE, 0, 0n, T + 10 * DAY)).toThrow(RangeError);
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
  it("is ceil(remaining / weeks) rounded up to a multiple of 100", () => {
    expect(restructuredInstallment(400_000_000n, 8)).toBe(50_000_000n);
    expect(restructuredInstallment(100_000_001n, 3)).toBe(33_333_400n);
    expect(restructuredInstallment(1_000n, 7)).toBe(200n);
  });

  it("throws RangeError for a term outside 2..12", () => {
    expect(() => restructuredInstallment(1_000n, 1)).toThrow(RangeError);
    expect(() => restructuredInstallment(1_000n, 13)).toThrow(RangeError);
  });
});
