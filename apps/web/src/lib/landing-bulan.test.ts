import { describe, expect, it } from "vitest";
import {
  applyHref,
  heroQuote,
  MONTHS,
  readCarried,
  tulisBulan,
} from "./landing";

describe("a loan term in whole months", () => {
  it("carries the months from the calculator to the form", () => {
    const href = applyHref(5_000_000, 6);
    expect(href).toBe("/ajukan?jumlah=5000000&bulan=6");
    expect(readCarried(href.split("?")[1] ?? "")).toEqual({
      amount: 5_000_000,
      months: 6,
    });
  });

  it("takes only 3 to 36 months, as the server does", () => {
    expect(MONTHS).toEqual({ min: 3, max: 36 });
    for (const months of [2, 37, 4.5]) {
      expect(applyHref(5_000_000, months)).toBe("/ajukan");
      expect(readCarried(`jumlah=5000000&bulan=${months}`)).toBeNull();
      expect(heroQuote(5_000_000, months, "2026-12-01")).toBeNull();
    }
  });

  it("ignores an older link in days or weeks", () => {
    expect(readCarried("jumlah=5000000&hari=56")).toBeNull();
    expect(readCarried("jumlah=5000000&minggu=8")).toBeNull();
  });

  it("quotes one installment every 30 days, at the rate asked", () => {
    const top = heroQuote(5_000_000, 3, "2026-12-01");
    const ten = heroQuote(5_000_000, 3, "2026-12-01", 1_000);
    expect(top?.rows.map((row) => row.dueDate)).toEqual([
      "2026-12-31",
      "2027-01-30",
      "2027-03-01",
    ]);
    expect(ten?.total).toBeLessThan(top?.total ?? 0);
    // The same figure the server quotes for this loan.
    expect(Math.abs((ten?.total ?? 0) - 5_083_566)).toBeLessThanOrEqual(3);
  });

  it("names the term", () => {
    expect(tulisBulan(1, "en")).toBe("1 month");
    expect(tulisBulan(6, "id")).toBe("6 bulan");
  });
});
