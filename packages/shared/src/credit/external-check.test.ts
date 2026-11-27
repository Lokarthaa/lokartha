import { describe, expect, it } from "vitest";
import { externalCheckOf } from "./external-check";
import type { Collectibility } from "./ideb";

const facility = (collectibility: Collectibility, outstanding = 1_000_000) => ({
  lender: "Bank Contoh",
  type: "kredit modal kerja",
  outstanding,
  collectibility,
  daysPastDue: 0,
});

describe("externalCheckOf", () => {
  it("is clear without open loans, or with current ones only", () => {
    expect(externalCheckOf({ facilities: [] })).toBe("clear");
    expect(externalCheckOf({ facilities: [facility(1)] })).toBe("clear");
  });

  it("notes a loan under special mention", () => {
    expect(externalCheckOf({ facilities: [facility(1), facility(2)] })).toBe(
      "special_mention",
    );
  });

  it.each([3, 4, 5] as const)("reports arrears at collectibility %i", (kol) => {
    expect(externalCheckOf({ facilities: [facility(2), facility(kol)] })).toBe(
      "arrears",
    );
  });

  it("ignores a loan that is already paid off", () => {
    expect(externalCheckOf({ facilities: [facility(5, 0)] })).toBe("clear");
  });
});
