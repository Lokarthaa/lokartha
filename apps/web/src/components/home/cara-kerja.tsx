"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useState } from "react";
import { SegmentedControl } from "@/components/hantui/segmented-control";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";

const LANGKAH = {
  usaha: [
    "Masuk dengan Google, email, atau nomor HP.",
    "Cek identitas.",
    "Hubungkan rekening usahamu.",
    "Lihat tawaran. Setuju kalau cocok.",
    "Dana cair ke rekeningmu dalam Rupiah.",
    "Cicil tiap minggu lewat QRIS atau virtual account.",
  ],
  pendana: [
    "Masuk dan cek identitas.",
    "Isi saldo.",
    `Pilih pengajuan, danai sebagian mulai ${formatRupiah(MIN_CONTRIBUTION)}.`,
    "Terima uang kembali tiap cicilan masuk.",
  ],
} as const;

type Untuk = keyof typeof LANGKAH;

/** Two numbered ways through the product, switched with the design's pill. */
export function CaraKerja() {
  const [untuk, setUntuk] = useState<Untuk>("usaha");
  const reduceMotion = useReducedMotion();
  return (
    <div className="cara-kerja">
      <SegmentedControl<Untuk>
        label="Cara kerja untuk"
        value={untuk}
        onValueChange={setUntuk}
        options={[
          { value: "usaha", label: "Untuk usaha" },
          { value: "pendana", label: "Untuk pendana" },
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.ol
          key={untuk}
          className="langkah"
          initial={reduceMotion ? false : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
          transition={{ duration: reduceMotion ? 0 : 0.22 }}
        >
          {LANGKAH[untuk].map((step, index) => (
            <li key={step} className="kartu">
              <span className="langkah-no" aria-hidden="true">
                {index + 1}
              </span>
              {step}
            </li>
          ))}
        </motion.ol>
      </AnimatePresence>
    </div>
  );
}
