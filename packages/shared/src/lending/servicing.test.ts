import { describe, expect, it } from "vitest";
import { lateFee, lenderDue, platformShare } from "./servicing";

describe("the platform's part of the interest", () => {
  it.each([
    [900, 15_000],
    [1_050, 12_857],
    [1_200, 11_250],
  ])("is 1,5 points of the %i bps rate", (aprBps, share) => {
    expect(platformShare(90_000, aprBps)).toBe(share);
  });

  it("leaves lenders the principal and the rest", () => {
    expect(lenderDue(5_000_000, 90_000, 900)).toBe(5_075_000);
    expect(lenderDue(5_000_000, 0, 900)).toBe(5_000_000);
  });
});

describe("lateFee", () => {
  const schedule = [
    { dueDate: "2026-12-04", amount: 1_000_000 },
    { dueDate: "2026-12-11", amount: 1_000_000 },
  ];
  const at = (
    today: string,
    payments: Array<{ date: string; amount: number }> = [],
    principal = 2_000_000,
  ) => lateFee({ principal, installments: schedule, payments, today });
  const none = { accrued: 0, paid: 0, owed: 0 };

  it("charges nothing up to and on the due date", () => {
    expect(at("2026-12-04")).toEqual(none);
    expect(
      at("2026-12-04", [{ date: "2026-12-04", amount: 1_000_000 }]),
    ).toEqual(none);
  });

  it("charges 0,1% a day of what is late", () => {
    expect(at("2026-12-05").owed).toBe(1_000);
    expect(at("2026-12-11").owed).toBe(7_000);
    // The second installment is late from the day after its own due date.
    expect(at("2026-12-13").owed).toBe(9_000 + 2_000);
  });

  it("stops growing on what has been paid", () => {
    const payments = [{ date: "2026-12-06", amount: 1_002_000 }];
    expect(at("2026-12-11", payments)).toEqual({
      accrued: 2_000,
      paid: 2_000,
      owed: 0,
    });
  });

  it("takes the fee out of a payment before the installment", () => {
    // 2 days late: 2.000 of fee, so 998.000 of the installment stays late.
    const payments = [{ date: "2026-12-06", amount: 1_000_000 }];
    expect(at("2026-12-07", payments)).toEqual({
      accrued: 2_002,
      paid: 2_000,
      owed: 2,
    });
  });

  it("counts money paid ahead against later installments", () => {
    const payments = [{ date: "2026-12-01", amount: 2_000_000 }];
    expect(at("2027-01-30", payments)).toEqual(none);
  });

  it("never passes 5% of the loan", () => {
    expect(at("2027-03-01").owed).toBe(100_000);
  });
});
