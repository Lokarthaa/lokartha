import { describe, expect, it } from "vitest";
import { hashCanonical } from "../canonical";
import { ICS_RULES_HASH, ICS_RULES_V1, ICS_RULES_VERSION } from "./rules";

describe("ICS rules", () => {
  it("pins the rules to a version and hash (bump both when the rules change)", () => {
    expect(ICS_RULES_VERSION).toBe("ics-1.1.0");
    expect(hashCanonical(ICS_RULES_V1)).toBe(ICS_RULES_HASH);
  });

  it("carries the owner decisions", () => {
    expect(ICS_RULES_V1.maxGradeByAnomaly.CIRCULAR_TRANSFER).toBe("C");
    expect("salaryShareMonthlyCv" in ICS_RULES_V1).toBe(false);
    expect(ICS_RULES_V1.cashflowCapShare).toBe(0.3);
    expect(ICS_RULES_V1.limit.min).toBe(2_000_000);
    expect(ICS_RULES_V1.limit.max).toBe(25_000_000);
    expect(Object.values(ICS_RULES_V1.weights).reduce((a, b) => a + b, 0)).toBe(
      100,
    );
  });
});
