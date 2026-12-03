"use client";

import { RATES } from "@/lib/direct";
import { useHeroExample } from "@/lib/hero-store";
import { formatBps, formatRupiah } from "@/lib/loan";

/**
 * The answer to "Berapa biaya pinjam?". It is the visitor's own estimate from
 * the hero once they typed one; before that, the range the system allows.
 */
export function BiayaContoh() {
  const example = useHeroExample();
  if (example) {
    return (
      <>
        {formatRupiah(example.cost)} untuk {formatRupiah(example.amount)} selama{" "}
        {example.weeks} minggu, dari hitungan di atas. Hasil cek usahamu bisa
        lebih murah.
      </>
    );
  }
  return (
    <>
      {formatBps(RATES.best).replace(",0%", "%")} sampai{" "}
      {formatBps(RATES.worst).replace(",0%", "%")} per tahun, tergantung hasil
      cek usahamu. Totalnya dalam Rupiah tampil sebelum kamu setuju.
    </>
  );
}
