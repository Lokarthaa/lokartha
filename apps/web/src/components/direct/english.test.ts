/**
 * Renders every screen in English and checks no Indonesian copy is left.
 * What people typed themselves (a business story, a business name) stays as
 * they wrote it, so the fixtures' own data is stripped first.
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JARGON, visibleText } from "../../test/plain-words";
import { BahasaTetap } from "../d/bahasa";
import { borrowerFixtures, buyerFixtures, lenderFixtures } from "./fixtures";

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({
    ready: true,
    authenticated: false,
    login: () => {},
    getAccessToken: async () => null,
  }),
  useLogin: () => ({ login: () => {} }),
  useSignTypedData: () => ({
    signTypedData: async () => ({ signature: "0x" }),
  }),
}));

/** Common Indonesian words that are not English words. */
const INDONESIAN =
  /\b(yang|dan|untuk|kamu|belum|sudah|dari|tidak|bisa|lagi|atau|dengan|setelah|sampai|kalau|supaya|tiap|minggu|hari|bulan|bayar|cicilan|pinjaman|pendana|saldo|usaha|rekening|lunas|telat|masuk|terima|kembali|semua|lihat|ajukan|tarik|kirim|tautan|halaman|dibayar|pengajuan|jatuh|tempo|denda|biaya|pemasukan|jumlah|tanggal|masih|perlu|ulang|coba|nanti|sekarang|bukti|akun|keluar|pilih|lanjut|selesai|hapus|simpan|salin|buka|tutup|dulu|juga|hanya|sekali|ini|itu|di|ke|sedang|menunggu|tagihan|faktur|pembeli|cair|terkumpul|mendanai|didanai|pemberitahuan|bantuan|riwayat|beranda|jelajah)\b/i;

/**
 * Text the fixtures carry as people's own words, not ours, and names that
 * stay as they are in English (e-Faktur is the tax office's own service).
 */
const DATA =
  /Beli [^.]*\.|Jenis usaha: [^\n]*|Lama usaha: [^\n]*|Tentang usaha: [^\n]*|Rencana pakai dana: [^\n]*|e-Faktur/g;

const english = (element: ReactElement) =>
  visibleText(
    renderToStaticMarkup(
      // biome-ignore lint/correctness/noChildrenProp: createElement's typing wants children in props here.
      createElement(BahasaTetap, { bahasa: "en", children: element }),
    ),
  ).replace(DATA, "");

const semua = [
  ...borrowerFixtures.map((f) => ({ ...f, sisi: "borrower" })),
  ...lenderFixtures.map((f) => ({ ...f, sisi: "lender" })),
  ...buyerFixtures.map((f) => ({ ...f, sisi: "buyer" })),
];

describe.each(semua)("$sisi in English: $name", ({ element, sisi }) => {
  const text = english(element);
  it("has no Indonesian copy left", () => {
    const m = text.match(INDONESIAN);
    expect(
      m
        ? text.slice(Math.max(0, (m.index ?? 0) - 60), (m.index ?? 0) + 60)
        : null,
    ).toBeNull();
  });
  if (sisi !== "lender") {
    it("uses everyday words only", () => {
      // "e-wallet" is the everyday English word for GoPay, OVO and the like.
      expect(text.replace(/e-wallet/gi, "").match(JARGON)?.[0]).toBeUndefined();
    });
  }
});
