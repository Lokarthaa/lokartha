import type { VerifiedSource } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { attestationPeriodEnd, periodEndAccepted } from "./attestations";

const DAY_S = 86_400;
const NOV_1 = Date.UTC(2026, 10, 1) / 1000;

const bank = (periodEnd: string): VerifiedSource =>
  ({ kind: "bank", data: { periodEnd } }) as VerifiedSource;
const qris = (dates: string[]): VerifiedSource =>
  ({
    kind: "qris",
    data: { settlements: dates.map((date) => ({ date })) },
  }) as VerifiedSource;
const payroll = (months: string[]): VerifiedSource =>
  ({
    kind: "payroll",
    data: { slips: months.map((month) => ({ month })) },
  }) as VerifiedSource;

describe("attestationPeriodEnd", () => {
  it("is midnight UTC of the day after a bank statement's end", () => {
    expect(attestationPeriodEnd(bank("2026-10-31"))).toBe(NOV_1);
    expect(attestationPeriodEnd(bank("2026-02-28"))).toBe(
      Date.UTC(2026, 2, 1) / 1000,
    );
  });

  it("is midnight UTC of the day after the last QRIS settlement", () => {
    expect(attestationPeriodEnd(qris(["2026-10-31", "2026-10-12"]))).toBe(
      NOV_1,
    );
    expect(attestationPeriodEnd(qris(["2026-10-12", "2026-10-30"]))).toBe(
      NOV_1 - DAY_S,
    );
    expect(attestationPeriodEnd(qris([]))).toBeNull();
  });

  it("is the first day after the last payroll month, across a year end", () => {
    expect(
      attestationPeriodEnd(payroll(["2026-08", "2026-10", "2026-09"])),
    ).toBe(NOV_1);
    expect(attestationPeriodEnd(payroll(["2026-12"]))).toBe(
      Date.UTC(2027, 0, 1) / 1000,
    );
    expect(attestationPeriodEnd(payroll([]))).toBeNull();
  });

  it("is none for iDeb", () => {
    expect(
      attestationPeriodEnd({
        kind: "ideb",
        data: {},
      } as unknown as VerifiedSource),
    ).toBeNull();
  });
});

describe("periodEndAccepted", () => {
  it("takes a period that has ended and is not older than the registry's window less a margin", () => {
    expect(periodEndAccepted(NOV_1, NOV_1)).toBe(true);
    expect(periodEndAccepted(NOV_1, NOV_1 + 6 * DAY_S)).toBe(true);
  });

  it("refuses a period that ends in the future", () => {
    expect(periodEndAccepted(NOV_1 + 1, NOV_1)).toBe(false);
  });

  it("refuses a period the registry would call too old, with the queue margin kept back", () => {
    expect(periodEndAccepted(NOV_1, NOV_1 + 7 * DAY_S)).toBe(false);
    expect(periodEndAccepted(NOV_1, NOV_1 + 7 * DAY_S - 3_600)).toBe(true);
    expect(periodEndAccepted(NOV_1, NOV_1 + 7 * DAY_S - 3_599)).toBe(false);
  });
});
