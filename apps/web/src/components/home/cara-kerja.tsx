"use client";

import { useState } from "react";
import { useT } from "@/components/d/bahasa";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";

const LANGKAH = {
  usaha: [
    {
      id: "Masuk dengan Google, email, atau nomor HP",
      en: "Sign in with Google, email, or a phone number",
    },
    { id: "Cek identitas", en: "Check your ID" },
    { id: "Hubungkan rekening usaha", en: "Connect your business account" },
    {
      id: "Lihat tawaran, setuju kalau cocok",
      en: "See the offer, agree if it suits you",
    },
    { id: "Dana cair ke saldomu", en: "The money lands in your balance" },
    { id: "Cicil tiap bulan", en: "Pay back every month" },
  ],
  pendana: [
    { id: "Masuk dan cek identitas", en: "Sign in and check your ID" },
    {
      id: "Isi saldo lewat halaman bayar",
      en: "Top up on the payment page",
    },
    {
      id: `Pilih pengajuan, danai mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
      en: `Pick an application, fund from ${formatRupiah(MIN_CONTRIBUTION)}`,
    },
    {
      id: "Uang kembali tiap cicilan masuk",
      en: "Money comes back with every payment",
    },
  ],
} as const;

type Untuk = keyof typeof LANGKAH;

/** t("Cara kerjanya", "How it works"): the title, a pill switch and numbered cards (design Main). */
export function CaraKerja() {
  const t = useT();
  const [untuk, setUntuk] = useState<Untuk>("usaha");
  return (
    <>
      <div className="lp-cara-atas">
        <h2 id="judul-cara" className="j j2">
          {t("Cara kerjanya", "How it works")}
        </h2>
        <div className="pil lp-cara-pil">
          {(
            [
              ["usaha", t("Untuk usaha", "For businesses")],
              ["pendana", t("Untuk pendana", "For lenders")],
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
          <li key={step.id} className="kartu">
            <span className="bul" aria-hidden="true">
              {index + 1}
            </span>
            <p className="b">{t(step)}</p>
          </li>
        ))}
      </ol>
    </>
  );
}
