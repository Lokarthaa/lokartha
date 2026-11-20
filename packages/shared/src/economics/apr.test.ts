import { describe, expect, it } from "vitest";
import { effectiveAnnualRate, nominalAnnualRate } from "./apr";

describe("nominalAnnualRate", () => {
  it("converts bps to a fraction", () => {
    expect(nominalAnnualRate(2100)).toBe(0.21);
    expect(nominalAnnualRate(0)).toBe(0);
  });
});

describe("effectiveAnnualRate", () => {
  it("includes the compounding and rounding effect for 21% over 8 weeks", () => {
    const rate = effectiveAnnualRate({
      principal: 500_000_000n,
      installment: 63_641_200n,
      termWeeks: 8,
    });
    expect(rate).toBeGreaterThan(0.2328);
    expect(rate).toBeLessThan(0.24);
  });

  it("is 0 when the installments only repay the principal", () => {
    const rate = effectiveAnnualRate({
      principal: 500_000_000n,
      installment: 62_500_000n,
      termWeeks: 8,
    });
    expect(rate).toBeCloseTo(0, 9);
  });

  it("rejects a cashflow that returns less than the principal", () => {
    expect(() =>
      effectiveAnnualRate({
        principal: 500_000_000n,
        installment: 1n,
        termWeeks: 8,
      }),
    ).toThrow(RangeError);
  });
});
