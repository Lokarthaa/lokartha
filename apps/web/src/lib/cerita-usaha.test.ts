import { describe, expect, it } from "vitest";
import { bacaCerita, buatCerita } from "./cerita-usaha";

describe("cerita usaha", () => {
  it("reads back what was written, one line per answer", () => {
    const teks = buatCerita({
      jenis: "Warung makan",
      lama: "1 sampai 3 tahun",
      tentang: "Jual nasi\nrames  tiap pagi",
      rencana: "Beli stok beras",
    });
    expect(teks.split("\n")).toHaveLength(4);
    expect(bacaCerita(teks)).toEqual({
      jenis: "Warung makan",
      lama: "1 sampai 3 tahun",
      tentang: "Jual nasi rames tiap pagi",
      rencana: "Beli stok beras",
      ringkas: "Beli stok beras",
    });
  });

  it("shows an old one-line purpose as it was", () => {
    expect(bacaCerita("Tambah stok dagangan")).toEqual({
      ringkas: "Tambah stok dagangan",
    });
  });
});
