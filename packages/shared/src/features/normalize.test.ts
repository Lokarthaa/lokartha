import { describe, expect, it } from "vitest";
import { namesMatch, normalizeName } from "./normalize";

describe("normalizeName", () => {
  it("uppercases, strips titles and punctuation, collapses spaces", () => {
    expect(normalizeName("H. Josjis, S.E.")).toBe("JOSJIS");
    expect(normalizeName("  Hj.  Siti   Aminah ")).toBe("SITI AMINAH");
    expect(normalizeName("Dr. Ir. Budi S.Kom")).toBe("BUDI");
    expect(normalizeName("Bapak Andi, S.T., M.M.")).toBe("ANDI");
    expect(normalizeName("Ibu Rina S.H.")).toBe("RINA");
  });

  it("drops punctuation inside names", () => {
    expect(normalizeName("Toko Maju-Jaya (Cabang 2)")).toBe(
      "TOKO MAJU JAYA CABANG 2",
    );
  });

  it("does not strip title-like letters inside ordinary words", () => {
    expect(normalizeName("Ibrahim Hidayat")).toBe("IBRAHIM HIDAYAT");
    expect(normalizeName("Irwan Drajat")).toBe("IRWAN DRAJAT");
  });
});

describe("normalizeName diacritics and dot-less titles", () => {
  it("strips diacritics before comparing", () => {
    expect(normalizeName("José García")).toBe("JOSE GARCIA");
  });

  it("strips dot-less titles as whole tokens", () => {
    expect(normalizeName("Hj Siti Aminah")).toBe("SITI AMINAH");
    expect(normalizeName("Dr Ir Budi SE ST SKom SH MM")).toBe("BUDI");
  });

  it("keeps a lone H token unless written H.", () => {
    expect(normalizeName("H Josjis")).toBe("H JOSJIS");
    expect(normalizeName("H. Josjis")).toBe("JOSJIS");
  });
});

describe("namesMatch", () => {
  it("matches names with and without diacritics", () => {
    expect(namesMatch("José García", "JOSE GARCIA")).toBe(true);
    expect(namesMatch("José", "José")).toBe(true);
    expect(namesMatch("Müller", "Mller")).toBe(false);
  });

  it("matches after normalization", () => {
    expect(namesMatch("H. Josjis, S.E.", "JOSJIS")).toBe(true);
  });

  it("rejects different names", () => {
    expect(namesMatch("Budi Santoso", "Budi Susanto")).toBe(false);
  });

  it("never matches two empty names", () => {
    expect(namesMatch("", "  ")).toBe(false);
    expect(namesMatch("H.", "Hj.")).toBe(false);
  });
});
