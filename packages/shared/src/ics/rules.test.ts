import { describe, expect, it } from "vitest";
import { hashCanonical } from "../canonical";
import { WINDOW_DAYS, WINDOW_WEEKS } from "../features";
import { ICS_RULES_HASH, ICS_RULES_V1, ICS_RULES_VERSION } from "./rules";

/**
 * Append-only: every released ICS rules version and the hash of its rules. Never edit or delete
 * an entry. Changing any weight, threshold or limit changes the hash, so the test below fails
 * until `ICS_RULES_VERSION` is bumped and a new entry is added.
 */
const REGISTRY: Readonly<Record<string, string>> = {
  "ics-1.1.0":
    "0x25442258d1f9772a60a262f68711a549b13336b2b1e37a41696464cf2ea72d8d",
  "ics-1.2.0":
    "0x00df87275805ea1ce1648ee24cc3ec2bc21371c4d6abb7d8c9959a84abbecac2",
};

describe("ICS rules", () => {
  it("the current version is registered with the current hash", () => {
    expect(Object.keys(REGISTRY)).toContain(ICS_RULES_VERSION);
    expect(hashCanonical(ICS_RULES_V1)).toBe(REGISTRY[ICS_RULES_VERSION]);
    expect(ICS_RULES_HASH).toBe(REGISTRY[ICS_RULES_VERSION]);
  });

  it("ties the window to the single window constants", () => {
    expect(ICS_RULES_V1.window.days).toBe(WINDOW_DAYS);
    expect(ICS_RULES_V1.window.weeks).toBe(WINDOW_WEEKS);
  });

  it("carries the owner decisions", () => {
    expect(ICS_RULES_V1.maxGradeByAnomaly.CIRCULAR_TRANSFER).toBe("C");
    expect("salaryShareMonthlyCv" in ICS_RULES_V1).toBe(false);
    expect(ICS_RULES_V1.cashflowCapShare).toBe(0.3);
    // Loans run on monthly terms of 3 to 36 months, like the contract.
    expect(ICS_RULES_V1.term).toEqual({ minMonths: 3, maxMonths: 36 });
    expect(ICS_RULES_V1.limit.min).toBe(2_000_000);
    expect(ICS_RULES_V1.limit.max).toBe(25_000_000);
    expect(Object.values(ICS_RULES_V1.weights).reduce((a, b) => a + b, 0)).toBe(
      100,
    );
  });
});
