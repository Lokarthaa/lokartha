import { describe, expect, it } from "vitest";
import { priorMonths } from "./proof-intake";

describe("priorMonths", () => {
  it("lists the months before the application month, nearest first", () => {
    expect(priorMonths("2026-11-01", 3)).toEqual([
      "2026-10",
      "2026-09",
      "2026-08",
    ]);
  });

  it("crosses the year boundary", () => {
    expect(priorMonths("2027-01-15", 3)).toEqual([
      "2026-12",
      "2026-11",
      "2026-10",
    ]);
    expect(priorMonths("2027-02-28", 2)).toEqual(["2027-01", "2026-12"]);
  });

  it("never includes the application month itself", () => {
    expect(priorMonths("2026-11-30", 2)).not.toContain("2026-11");
  });
});
