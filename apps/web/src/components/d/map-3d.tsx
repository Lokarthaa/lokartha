"use client";

import { type PointerEvent, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import type { Teks } from "@/lib/bahasa";
import { formatRupiah } from "@/lib/loan";

export type KeadaanSekat = "lunas" | "telat" | "ini" | "belum";

export interface BarisMap {
  seq: number;
  /** Already formatted, e.g. "Kamis, 11 Des". */
  tanggal: string;
  jumlah: number;
  keadaan: KeadaanSekat;
}

const LEBAR_TAB = 34;
const KATA: Record<KeadaanSekat, Teks> = {
  lunas: { id: "Sudah lunas", en: "Paid" },
  telat: { id: "Telat, kena denda harian", en: "Late, with a daily fee" },
  ini: { id: "Berikutnya", en: "Next" },
  belum: { id: "Belum jatuh tempo", en: "Not due yet" },
};

/**
 * The design's folder: one loan is one folder, one installment is one slot
 * with a numbered tab. Drag to turn it; tap a tab to lift its slot. The
 * colors carry a word too (on the lifted slot and in the tab's label), so
 * status is never color alone.
 */
export function Map3D({
  rows,
  judul,
  pilih,
  onPilih,
  warna = "langit",
  jatuh = 0,
  slip,
}: {
  rows: BarisMap[];
  /** On the front of the folder. */
  judul: string;
  pilih: number | null;
  onPilih: (index: number | null) => void;
  warna?: "langit" | "daisy";
  /** Changes when a payment slip should drop in. */
  jatuh?: number;
  /** What the dropping slip says. */
  slip?: { jumlah: number };
}) {
  const t = useT();
  const [putar, setPutar] = useState({ x: -8, y: -18 });
  const tarik = useRef<{ x: number; y: number; px: number; py: number } | null>(
    null,
  );
  const n = rows.length;
  if (n === 0) return null;
  const lunas = rows.filter((row) => row.keadaan === "lunas").length;
  const dipilih = pilih !== null ? rows[pilih] : undefined;
  const jarak = Math.min(30, (268 - LEBAR_TAB - 16) / Math.max(1, n - 1));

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
  const w =
    warna === "daisy"
      ? { "--w1": "#B4458F", "--w2": "#DD88C1" }
      : { "--w1": "#2F66C8", "--w2": "#6D9AE6" };

  return (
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
              ...w,
            } as React.CSSProperties
          }
        >
          <div className="amp-blk" />
          <div className="amp-sisi ki" />
          {rows.map((row, i) => {
            const naik = pilih === i;
            const z = -44 + (i * 88) / Math.max(1, n - 1);
            const kelas =
              row.keadaan === "lunas"
                ? "l"
                : row.keadaan === "telat"
                  ? "t"
                  : row.keadaan === "ini"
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
                  aria-label={`${t("Cicilan", "Payment")} ${row.seq}, ${t(KATA[row.keadaan])}`}
                  onClick={() => onPilih(naik ? null : i)}
                >
                  {row.seq}
                </button>
                <div className="amp-isi" aria-hidden={!naik}>
                  <span className="ket">
                    {t("Cicilan", "Payment")} {row.seq} · {row.tanggal}
                  </span>
                  <b>{formatRupiah(row.jumlah)}</b>
                  <span className="ket">{t(KATA[row.keadaan])}</span>
                </div>
              </div>
            );
          })}
          {slip ? (
            <div
              key={jatuh}
              className={jatuh ? "amp-slip jatuh" : "amp-slip"}
              aria-hidden="true"
            >
              <span>{t("Bukti bayar", "Receipt")}</span>
              <b>{formatRupiah(slip.jumlah)}</b>
              <span className="hijau">{t("Lunas", "Paid")}</span>
            </div>
          ) : null}
          <div className="amp-sisi ka" />
          <div className="amp-dpn">
            <b>{judul}</b>
            <span>
              {t(
                `${lunas} dari ${n} cicilan lunas`,
                `${lunas} of ${n} payments made`,
              )}
            </span>
            <i>
              <em style={{ width: `${(lunas / n) * 100}%` }} />
            </i>
          </div>
        </div>
      </div>
      <p className="visually-hidden" aria-live="polite">
        {dipilih
          ? `${t("Cicilan", "Payment")} ${dipilih.seq}, ${formatRupiah(dipilih.jumlah)}, ${t(KATA[dipilih.keadaan])}`
          : ""}
      </p>
    </div>
  );
}

/** What the folder's colors mean, in words. */
export function LegendaMap() {
  const t = useT();
  return (
    <ul
      className="amp-legenda"
      aria-label={t("Arti warna sekat", "What the colours mean")}
    >
      <li>
        <i className="l" /> {t("Lunas", "Paid")}
      </li>
      <li>
        <i className="i" /> {t("Berikutnya", "Next")}
      </li>
      <li>
        <i className="t" /> {t("Telat", "Late")}
      </li>
      <li>
        <i /> {t("Belum", "Not yet")}
      </li>
    </ul>
  );
}
