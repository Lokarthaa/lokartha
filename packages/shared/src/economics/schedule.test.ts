import { describe, expect, it } from "vitest";
import { loanTotals } from "./annuity";
import { installmentSchedule } from "./schedule";

const T = 1_700_000_000;
const WEEK = 7 * 86_400;

describe("installmentSchedule", () => {
  const rows = installmentSchedule(500_000_000n, 2100, 8, T);

  it("has one row per week with weekly due dates", () => {
    expect(rows).toHaveLength(8);
    expect(rows.map((r) => r.week)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows[0]?.dueUnix).toBe(T + WEEK);
    expect(rows[7]?.dueUnix).toBe(T + 8 * WEEK);
  });

  it("uses the contract installment and pro-rata interest", () => {
    expect(rows[0]).toEqual({
      week: 1,
      dueUnix: T + WEEK,
      installment: 63_641_200n,
      principalPart: 62_500_000n,
      interestPart: 1_141_200n,
      remainingPrincipal: 437_500_000n,
    });
  });

  it("sums to the totals and ends with zero principal", () => {
    const totals = loanTotals(500_000_000n, 2100, 8);
    const interest = rows.reduce((a, r) => a + r.interestPart, 0n);
    const principal = rows.reduce((a, r) => a + r.principalPart, 0n);
    const paid = rows.reduce((a, r) => a + r.installment, 0n);
    expect(interest).toBe(totals.totalInterest);
    expect(principal).toBe(500_000_000n);
    expect(paid).toBe(totals.totalDue);
    expect(rows[7]?.remainingPrincipal).toBe(0n);
  });

  it("stays consistent across the supported ranges", () => {
    for (const apr of [0, 1800, 2400, 3600]) {
      for (const weeks of [2, 5, 12]) {
        const r = installmentSchedule(333_333_300n, apr, weeks, T);
        expect(r.at(-1)?.remainingPrincipal).toBe(0n);
        for (const row of r) {
          expect(row.principalPart + row.interestPart).toBe(row.installment);
          expect(row.principalPart >= 0n).toBe(true);
        }
      }
    }
  });
});
