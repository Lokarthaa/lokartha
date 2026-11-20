import { describe, expect, it } from "vitest";
import { loanTotals } from "./annuity";
import { projectPoolYield } from "./pool";

describe("projectPoolYield", () => {
  const base = {
    poolValue: 10_000_000_000n,
    utilizationBps: 5000,
    lossRateBps: 0,
    aprBps: 2100,
    termWeeks: 8,
    serviceFeeBps: 0,
  };

  it("with no loss and no fee the net return equals the interest", () => {
    const r = projectPoolYield(base);
    expect(r.lossWrittenDown).toBe(0n);
    expect(r.feePaid).toBe(0n);
    expect(r.netReturn).toBe(r.interestEarned);
    expect(r.interestEarned).toBe(
      loanTotals(5_000_000_000n, 2100, 8).totalInterest,
    );
  });

  it("applies the service fee to interest and the loss rate to principal", () => {
    const r = projectPoolYield({
      ...base,
      lossRateBps: 200,
      serviceFeeBps: 1000,
    });
    const interest = loanTotals(5_000_000_000n, 2100, 8).totalInterest;
    expect(r.feePaid).toBe((interest * 1000n) / 10_000n);
    expect(r.lossWrittenDown).toBe(100_000_000n);
    expect(r.netReturn).toBe(interest - r.feePaid - r.lossWrittenDown);
  });

  it("is zero for zero utilization", () => {
    const r = projectPoolYield({ ...base, utilizationBps: 0 });
    expect(r).toEqual({
      interestEarned: 0n,
      feePaid: 0n,
      lossWrittenDown: 0n,
      netReturn: 0n,
    });
  });

  it("rejects out-of-range basis points", () => {
    expect(() => projectPoolYield({ ...base, utilizationBps: 10_001 })).toThrow(
      RangeError,
    );
    expect(() => projectPoolYield({ ...base, lossRateBps: 10_001 })).toThrow(
      RangeError,
    );
    expect(() => projectPoolYield({ ...base, serviceFeeBps: 10_001 })).toThrow(
      RangeError,
    );
  });
});
