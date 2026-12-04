"use client";

import { useState } from "react";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";

const LANGKAH = {
  usaha: [
    "Masuk dengan Google, email, atau nomor HP",
    "Cek identitas",
    "Hubungkan rekening usaha",
    "Lihat tawaran, setuju kalau cocok",
    "Dana cair ke saldomu",
    "Cicil tiap minggu",
  ],
  pendana: [
    "Masuk dan cek identitas",
    "Isi saldo lewat halaman bayar",
    `Pilih pengajuan, danai mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
    "Uang kembali tiap cicilan masuk",
  ],
} as const;

type Untuk = keyof typeof LANGKAH;

/** "Cara kerjanya": the title, a pill switch and numbered cards (design Main). */
export function CaraKerja() {
  const [untuk, setUntuk] = useState<Untuk>("usaha");
  return (
    <>
      <div className="lp-cara-atas">
        <h2 id="judul-cara" className="j j2">
          Cara kerjanya
        </h2>
        <div className="pil lp-cara-pil">
          {(
            [
              ["usaha", "Untuk usaha"],
              ["pendana", "Untuk pendana"],
            ] as const
          ).map(([kunci, kata]) => (
            <button
              key={kunci}
              type="button"
              className={untuk === kunci ? "on" : undefined}
              aria-pressed={untuk === kunci}
              onClick={() => setUntuk(kunci)}
            >
              {kata}
            </button>
          ))}
        </div>
      </div>
      <ol className={`lp-langkah ${untuk}`} aria-live="polite">
        {LANGKAH[untuk].map((step, index) => (
          <li key={step} className="kartu">
            <span className="bul" aria-hidden="true">
              {index + 1}
            </span>
            <p className="b">{step}</p>
          </li>
        ))}
      </ol>
    </>
  );
}
