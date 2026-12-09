import { describe, expect, it } from "vitest";
import { loanTotals } from "./annuity";
import { installmentSchedule } from "./schedule";

const T = 1_700_000_000;
const MONTH = 30 * 86_400;

describe("installmentSchedule", () => {
  const rows = installmentSchedule(500_000_000n, 900, 8, T);

  it("has one row per month, due every 30 days", () => {
    expect(rows).toHaveLength(8);
    expect(rows.map((r) => r.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows[0]?.dueUnix).toBe(T + MONTH);
    expect(rows[7]?.dueUnix).toBe(T + 8 * MONTH);
  });

  it("uses the contract installment and pro-rata interest", () => {
    expect(rows[0]).toEqual({
      month: 1,
      dueUnix: T + MONTH,
      installment: 64_627_800n,
      principalPart: 62_500_000n,
      interestPart: 2_127_800n,
      remainingPrincipal: 437_500_000n,
    });
  });

  it("sums to the totals and ends with zero principal", () => {
    const totals = loanTotals(500_000_000n, 900, 8);
    const interest = rows.reduce((a, r) => a + r.interestPart, 0n);
    const principal = rows.reduce((a, r) => a + r.principalPart, 0n);
    const paid = rows.reduce((a, r) => a + r.installment, 0n);
    expect(interest).toBe(totals.totalInterest);
    expect(principal).toBe(500_000_000n);
    expect(paid).toBe(totals.totalDue);
    expect(rows[7]?.remainingPrincipal).toBe(0n);
  });

  it("stays consistent across the supported ranges", () => {
    for (const apr of [750, 900, 1200]) {
      for (const months of [3, 12, 36]) {
        const r = installmentSchedule(333_333_300n, apr, months, T);
        expect(r.at(-1)?.remainingPrincipal).toBe(0n);
        for (const row of r) {
          expect(row.principalPart + row.interestPart).toBe(row.installment);
          expect(row.principalPart >= 0n).toBe(true);
        }
      }
    }
  });
});
