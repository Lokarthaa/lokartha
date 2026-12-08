import { describe, expect, it } from "vitest";
import {
  applyHref,
  lamaDari,
  readCarried,
  TENOR_DAYS,
  tulisLama,
} from "./landing";

describe("a loan term of any length", () => {
  it("carries the days from the calculator to the form", () => {
    const href = applyHref(5_000_000, 45);
    expect(href).toBe("/ajukan?jumlah=5000000&hari=45");
    expect(readCarried(href.split("?")[1] ?? "")).toEqual({
      amount: 5_000_000,
      tenorDays: 45,
    });
  });

  it("takes a term far past twelve weeks", () => {
    expect(readCarried("jumlah=5000000&hari=365")?.tenorDays).toBe(365);
  });

  it("still reads an older link in weeks", () => {
    expect(readCarried("jumlah=5000000&minggu=8")?.tenorDays).toBe(56);
  });

  it("refuses a term shorter than allowed", () => {
    expect(readCarried(`jumlah=5000000&hari=${TENOR_DAYS.min - 1}`)).toBeNull();
    expect(applyHref(5_000_000, TENOR_DAYS.min - 1)).toBe("/ajukan");
  });

  it("names the term in its largest whole unit", () => {
    expect(lamaDari(60)).toEqual({ angka: 2, satuan: "bulan" });
    expect(lamaDari(56)).toEqual({ angka: 8, satuan: "minggu" });
    expect(lamaDari(45)).toEqual({ angka: 45, satuan: "hari" });
    expect(tulisLama(30, "en")).toBe("1 month");
    expect(tulisLama(45, "id")).toBe("45 hari");
  });
});
