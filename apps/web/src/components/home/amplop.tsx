"use client";

import { type ReactNode, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { LegendaMap, Map3D } from "@/components/d/map-3d";
import { useToast } from "@/components/d/toast";
import { heroQuote } from "@/lib/landing";
import { formatHari, formatRupiah } from "@/lib/loan";

type Keadaan = "lunas" | "telat" | "belum";

const CONTOH = { jumlah: 3_000_000, minggu: 8 };
const awal = (n: number): Keadaan[] =>
  Array.from({ length: n }, (_, i) => (i < 3 ? "lunas" : "belum"));

/**
 * The folder explainer on the landing page: pay or miss the next installment
 * to see what changes. An illustration: nothing is saved.
 */
export function Amplop({ children }: { children?: ReactNode }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const quote = heroQuote(
    CONTOH.jumlah,
    CONTOH.minggu,
    new Date().toISOString().slice(0, 10),
  );
  const rows = quote?.rows ?? [];
  const toast = useToast();
  const [keadaan, setKeadaan] = useState<Keadaan[]>(() => awal(rows.length));
  const [pilih, setPilih] = useState<number | null>(null);
  const [jatuh, setJatuh] = useState(0);

  const berikut = keadaan.findIndex((k) => k !== "lunas");
  const telat = berikut >= 0 && keadaan[berikut] === "telat";

  const bayar = () => {
    if (berikut < 0) return;
    setKeadaan((now) => now.map((k, i) => (i === berikut ? "lunas" : k)));
    setPilih(null);
    setJatuh(Date.now());
    toast(
      t(
        `Cicilan ${berikut + 1} lunas. Sekatnya jadi hijau.`,
        `Payment ${berikut + 1} paid. Its pocket turns green.`,
      ),
    );
  };
  const lewat = () => {
    if (berikut < 0) return;
    setKeadaan((now) => now.map((k, i) => (i === berikut ? "telat" : k)));
    setPilih(berikut);
    toast(
      t(
        `Cicilan ${berikut + 1} telat. Sekatnya jadi merah.`,
        `Payment ${berikut + 1} is late. Its pocket turns red.`,
      ),
      "gagal",
    );
  };
  const ulang = () => {
    setKeadaan(awal(rows.length));
    setPilih(null);
  };

  if (rows.length === 0) return null;
  return (
    <>
      <div className="lp-map-teks">
        {children}
        <LegendaMap />
      </div>
      <div className="lp-map-3d">
        <Map3D
          judul={t("Modal usaha", "Working capital")}
          pilih={pilih}
          onPilih={setPilih}
          jatuh={jatuh}
          slip={{ jumlah: quote?.weekly ?? 0 }}
          rows={rows.map((row, i) => {
            const k = keadaan[i] ?? "belum";
            return {
              seq: row.seq,
              tanggal: formatHari(row.dueDate, bhs),
              jumlah: row.principal + row.interest,
              keadaan: k === "belum" && i === berikut ? "ini" : k,
            };
          })}
        />
      </div>
      <div className="lp-map-aksi">
        <div className="amp-tombol">
          {berikut >= 0 ? (
            <button type="button" className="btn lp-bayar" onClick={bayar}>
              {t("Bayar sekat", "Pay pocket")} {berikut + 1}
            </button>
          ) : (
            <span className="chip c-r lp-lunas">
              <Ikon nama="centang" /> {t("Semua lunas", "All paid")}
            </span>
          )}
          <button
            type="button"
            className="btn btn-garis"
            onClick={lewat}
            disabled={berikut < 0 || telat}
          >
            {t("Kalau telat?", "What if I'm late?")}
          </button>
          <button
            type="button"
            className="btn btn-garis"
            onClick={ulang}
            aria-label={t("Ulang dari awal", "Start over")}
          >
            <Ikon nama="ulang" />
            <span className="lp-hp-saja">{t("Ulangi", "Start over")}</span>
          </button>
        </div>
        <p className="kk redup">
          {t(
            `Contoh pinjaman ${formatRupiah(CONTOH.jumlah)}, ${CONTOH.minggu} minggu. Geser mapnya untuk memutar. Ketuk tab angka untuk membuka sekat.`,
            `Example loan of ${formatRupiah(CONTOH.jumlah)}, ${CONTOH.minggu} weeks. Drag the folder to turn it. Tap a number tab to open its pocket.`,
          )}
        </p>
      </div>
    </>
  );
}
