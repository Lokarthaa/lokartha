"use client";

import { type PointerEvent, useRef, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { useToast } from "@/components/d/toast";
import { heroQuote } from "@/lib/landing";
import { formatHari, formatRupiah } from "@/lib/loan";

type Keadaan = "lunas" | "telat" | "belum";

const CONTOH = { jumlah: 3_000_000, minggu: 8 };
const LEBAR_TAB = 34;

/**
 * The folder explainer from the design: one loan is one folder, one
 * installment is one slot. Drag to turn it, tap a tab to lift a slot, pay or
 * miss the next one to see what changes. An illustration: nothing is saved.
 */
export function Amplop() {
  const quote = heroQuote(
    CONTOH.jumlah,
    CONTOH.minggu,
    new Date().toISOString().slice(0, 10),
  );
  const rows = quote?.rows ?? [];
  const n = rows.length;
  const toast = useToast();
  const [keadaan, setKeadaan] = useState<Keadaan[]>(() =>
    rows.map((_, i) => (i < 3 ? "lunas" : "belum")),
  );
  const [pilih, setPilih] = useState<number | null>(null);
  const [jatuh, setJatuh] = useState(0);
  const [putar, setPutar] = useState({ x: -8, y: -18 });
  const tarik = useRef<{ x: number; y: number; px: number; py: number } | null>(
    null,
  );

  const berikut = keadaan.findIndex((k) => k !== "lunas");
  const lunas = keadaan.filter((k) => k === "lunas").length;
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
    setKeadaan(rows.map((_, i) => (i < 3 ? "lunas" : "belum")));
    setPilih(null);
    setPutar({ x: -8, y: -18 });
  };

  const mulaiTarik = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    tarik.current = { ...putar, px: event.clientX, py: event.clientY };
  };
  const geser = (event: PointerEvent<HTMLDivElement>) => {
    const awal = tarik.current;
    if (!awal) return;
    setPutar({
      y: Math.max(-55, Math.min(55, awal.y + (event.clientX - awal.px) / 3)),
      x: Math.max(-32, Math.min(12, awal.x - (event.clientY - awal.py) / 4)),
    });
  };
  const lepas = () => {
    tarik.current = null;
  };

  if (n === 0) return null;
  const jarak = (268 - LEBAR_TAB - 16) / Math.max(1, n - 1);
  const dipilih = pilih !== null ? rows[pilih] : null;

  return (
    <div className="amplop">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: turning the folder by drag is decoration; every action has a button. */}
      <div
        className="amp-scene"
        onPointerDown={mulaiTarik}
        onPointerMove={geser}
        onPointerUp={lepas}
        onPointerCancel={lepas}
      >
        <div className="amp-bayang" />
        <div className="amp-goyang">
          <div
            className="amp"
            style={
              {
                transform: `rotateX(${putar.x}deg) rotateY(${putar.y}deg)`,
                "--w1": "#2F66C8",
                "--w2": "#6D9AE6",
              } as React.CSSProperties
            }
          >
            <div className="amp-blk" />
            <div className="amp-sisi ki" />
            {rows.map((row, i) => {
              const k = keadaan[i];
              const naik = pilih === i;
              const z = -44 + (i * 88) / Math.max(1, n - 1);
              const kelas =
                k === "lunas"
                  ? "l"
                  : k === "telat"
                    ? "t"
                    : i === berikut
                      ? "i"
                      : "";
              return (
                <div
                  key={row.seq}
                  className={naik ? "amp-skt naik" : "amp-skt"}
                  style={{
                    transform: `translateZ(${z}px) translateY(${naik ? -78 : 0}px)`,
                  }}
                >
                  <button
                    type="button"
                    className={`amp-tab ${kelas}`}
                    style={{ left: 8 + i * jarak }}
                    aria-pressed={naik}
                    aria-label={`Lihat cicilan ${row.seq}`}
                    onClick={() => setPilih(naik ? null : i)}
                  >
                    {row.seq}
                  </button>
                  <div className="amp-isi" aria-hidden={!naik}>
                    <span className="ket">
                      Cicilan {row.seq} · {formatHari(row.dueDate)}
                    </span>
                    <b>{formatRupiah(row.principal + row.interest)}</b>
                    <span className="ket">
                      {k === "lunas"
                        ? "Sudah lunas"
                        : k === "telat"
                          ? "Telat, kena denda harian"
                          : i === berikut
                            ? "Berikutnya"
                            : "Belum jatuh tempo"}
                    </span>
                  </div>
                </div>
              );
            })}
            <div
              key={jatuh}
              className={jatuh ? "amp-slip jatuh" : "amp-slip"}
              aria-hidden="true"
            >
              <span>Bukti bayar</span>
              <b>{formatRupiah(quote?.weekly ?? 0)}</b>
              <span className="hijau">Lunas</span>
            </div>
            <div className="amp-sisi ka" />
            <div className="amp-dpn">
              <b>Modal usaha</b>
              <span>
                {lunas} dari {n} cicilan lunas
              </span>
              <i>
                <em style={{ width: `${(lunas / n) * 100}%` }} />
              </i>
            </div>
          </div>
        </div>
      </div>

      <p className="visually-hidden" aria-live="polite">
        {dipilih
          ? `Cicilan ${dipilih.seq}, ${formatRupiah(dipilih.principal + dipilih.interest)}`
          : ""}
      </p>

      <ul className="amp-legenda" aria-label="Arti warna sekat">
        <li>
          <i className="l" /> Lunas
        </li>
        <li>
          <i className="i" /> Berikutnya
        </li>
        <li>
          <i className="t" /> Telat
        </li>
        <li>
          <i /> Belum
        </li>
      </ul>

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
