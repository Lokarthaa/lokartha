import { describe, expect, it } from "vitest";
import {
  addDays,
  dayNumber,
  daysBetween,
  WINDOW_DAYS,
  WINDOW_WEEKS,
  windowOf,
} from "./window";

describe("windowOf", () => {
  it("is 91 days ending the day before the application date", () => {
    expect(WINDOW_DAYS).toBe(91);
    expect(WINDOW_WEEKS).toBe(13);
    const w = windowOf("2026-04-11");
    expect(w).toEqual({ start: "2026-01-10", end: "2026-04-10" });
    expect(daysBetween(w.start, w.end) + 1).toBe(WINDOW_DAYS);
  });

  it("crosses month and year boundaries", () => {
    expect(windowOf("2026-01-01")).toEqual({
      start: "2025-10-02",
      end: "2025-12-31",
    });
  });

  it("handles leap days", () => {
    expect(windowOf("2024-03-01").end).toBe("2024-02-29");
  });
});

describe("date helpers", () => {
  it("addDays and daysBetween are inverse", () => {
    expect(addDays("2026-02-27", 2)).toBe("2026-03-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-01-01", "2026-01-31")).toBe(30);
    expect(dayNumber("1970-01-02")).toBe(1);
  });
});
