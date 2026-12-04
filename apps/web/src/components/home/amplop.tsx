"use client";

import { useState } from "react";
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
export function Amplop() {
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
    toast(`Cicilan ${berikut + 1} lunas. Sekatnya jadi hijau.`);
  };
  const lewat = () => {
    if (berikut < 0) return;
    setKeadaan((now) => now.map((k, i) => (i === berikut ? "telat" : k)));
    setPilih(berikut);
    toast(`Cicilan ${berikut + 1} telat. Sekatnya jadi merah.`, "gagal");
  };
  const ulang = () => {
    setKeadaan(awal(rows.length));
    setPilih(null);
  };

  if (rows.length === 0) return null;
  return (
    <div className="amplop">
      <Map3D
        judul="Modal usaha"
        pilih={pilih}
        onPilih={setPilih}
        jatuh={jatuh}
        slip={{ jumlah: quote?.weekly ?? 0 }}
        rows={rows.map((row, i) => {
          const k = keadaan[i] ?? "belum";
          return {
            seq: row.seq,
            tanggal: formatHari(row.dueDate),
            jumlah: row.principal + row.interest,
            keadaan: k === "belum" && i === berikut ? "ini" : k,
          };
        })}
      />
      <LegendaMap />
      <div className="amp-tombol">
        {berikut >= 0 ? (
          <>
            <button type="button" className="btn btn-k" onClick={bayar}>
              <Ikon nama="centang" />
              Bayar cicilan {berikut + 1}
            </button>
            {telat ? null : (
              <button
                type="button"
                className="btn btn-garis btn-k"
                onClick={lewat}
              >
                Kalau telat?
              </button>
            )}
          </>
        ) : (
          <p className="chip c-r">Semua lunas</p>
        )}
        <button type="button" className="btn btn-garis btn-k" onClick={ulang}>
          <Ikon nama="ulang" />
          Ulang
        </button>
      </div>
      <p className="kk redup amp-catatan">
        Contoh pinjaman {formatRupiah(CONTOH.jumlah)}, {CONTOH.minggu} minggu.
        Geser mapnya untuk memutar, ketuk nomor untuk melihat sekat.
      </p>
    </div>
  );
}
