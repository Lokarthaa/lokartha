import { describe, expect, it } from "vitest";
import { utcDate } from "./applications";

describe("utcDate", () => {
  it("keeps the UTC day at the last millisecond of the day", () => {
    expect(utcDate(Date.UTC(2026, 10, 20, 23, 59, 59, 999))).toBe("2026-11-20");
  });

  it("uses the UTC day, not a UTC+7 local day", () => {
    // 2026-11-21T00:00+07:00 is still 2026-11-20 in UTC.
    expect(utcDate(Date.parse("2026-11-20T17:00:00Z"))).toBe("2026-11-20");
  });

  it("rolls over exactly at UTC midnight", () => {
    expect(utcDate(Date.UTC(2026, 10, 21))).toBe("2026-11-21");
  });
});
