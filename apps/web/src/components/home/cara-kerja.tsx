"use client";

import { useId, useState } from "react";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";

const UNTUK_USAHA = [
  "Masuk dengan Google.",
  "Cek identitas.",
  "Hubungkan rekening usahamu.",
  "Lihat tawaran. Setuju kalau cocok.",
  "Dana cair ke rekeningmu dalam Rupiah.",
  "Cicil tiap minggu lewat QRIS atau virtual account.",
];

const UNTUK_PENDANA = [
  "Masuk dengan Google dan cek identitas.",
  "Isi saldo.",
  `Pilih pengajuan, danai sebagian mulai ${formatRupiah(MIN_CONTRIBUTION)}.`,
  "Terima uang kembali tiap cicilan masuk.",
];

const TABS = [
  { id: "usaha", label: "Untuk usaha", steps: UNTUK_USAHA },
  { id: "pendana", label: "Untuk pendana", steps: UNTUK_PENDANA },
] as const;

/** Two numbered ways through the product. Numbered because the steps are in order. */
export function CaraKerja() {
  const [active, setActive] = useState<(typeof TABS)[number]["id"]>("usaha");
  const base = useId();
  return (
    <div className="cara-kerja">
      <div className="segmented" role="tablist" aria-label="Cara kerja">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`${base}-${tab.id}`}
            aria-selected={active === tab.id}
            aria-controls={`${base}-panel-${tab.id}`}
            className={active === tab.id ? "tab selected" : "tab"}
            onClick={() => setActive(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {TABS.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`${base}-panel-${tab.id}`}
          aria-labelledby={`${base}-${tab.id}`}
          hidden={active !== tab.id}
        >
          <ol className="langkah">
            {tab.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      ))}
    </div>
  );
}
