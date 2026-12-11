import { describe, expect, it } from "vitest";
import { effectiveAnnualRate, nominalAnnualRate } from "./apr";

describe("nominalAnnualRate", () => {
  it("converts bps to a fraction", () => {
    expect(nominalAnnualRate(2100)).toBe(0.21);
    expect(nominalAnnualRate(0)).toBe(0);
  });
});

describe("effectiveAnnualRate", () => {
  it("includes the compounding and rounding effect for 12% over 12 months", () => {
    const rate = effectiveAnnualRate({
      principal: 1_000_000_000n,
      installment: 88_848_800n,
      termMonths: 12,
    });
    // 1% a month compounds to 12.68% a year; rounding the installment up adds a little.
    expect(rate).toBeGreaterThan(0.1268);
    expect(rate).toBeLessThan(0.1275);
  });

  it("compounds the monthly rate twelve times, not fifty-two", () => {
    const rate = effectiveAnnualRate({
      principal: 1_000_000_000n,
      installment: 88_848_800n,
      termMonths: 12,
    });
    expect(rate).toBeGreaterThan(nominalAnnualRate(1200));
    expect(rate).toBeCloseTo(1.01 ** 12 - 1, 3);
  });

  it("is 0 when the installments only repay the principal", () => {
    const rate = effectiveAnnualRate({
      principal: 600_000_000n,
      installment: 50_000_000n,
      termMonths: 12,
    });
    expect(rate).toBeCloseTo(0, 9);
  });

  it("rejects a cashflow that returns less than the principal", () => {
    expect(() =>
      effectiveAnnualRate({
        principal: 500_000_000n,
        installment: 1n,
        termMonths: 8,
      }),
    ).toThrow(RangeError);
  });
});
