"use client";

import Link from "next/link";
import { type PointerEvent, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { KulitSaku } from "@/components/d/kantong";

/** One card in the pocket: a funded business, or the way to find more. */
export interface KartuSaku {
  id: string;
  nama: string;
  kota: string;
  jenis: string;
  status: string;
  /** The chip's colour class, e.g. "c-r". */
  chip: string;
  share: string;
  sub: string;
  /** 0–100. */
  prog: number;
  latar: string;
  ilus: string;
  mati?: boolean;
  aksi: string;
  href?: string;
  onBuka?: () => void;
}

/** How far apart the fanned cards sit. */
const JARAK = 124;

/**
 * The pocket carousel from the design's Lender home frames: what the lender
 * funded as cards fanned over a purple pocket. Drag, the arrows, the dots or
 * ← → move along; the pocket shows the picked one's numbers.
 */
export function SakuPool({ kartu }: { kartu: KartuSaku[] }) {
  const t = useT();
  const [idx, setIdx] = useState(0);
  const [dx, setDx] = useState(0);
  const [seret, setSeret] = useState(false);
  const turun = useRef<number | null>(null);
  const geserTerakhir = useRef(0);
  const ke = (i: number) => {
    setIdx(Math.max(0, Math.min(kartu.length - 1, i)));
    setDx(0);
    setSeret(false);
  };
  const d = kartu[idx];
  if (!d) return null;

  const onTurun = (e: PointerEvent) => {
    turun.current = e.clientX;
  };
  const onGerak = (e: PointerEvent) => {
    if (turun.current === null) return;
    const jarak = e.clientX - turun.current;
    if (Math.abs(jarak) > 6) {
      setSeret(true);
      setDx(jarak);
    }
  };
  const onNaik = () => {
    if (turun.current === null) return;
    turun.current = null;
    if (Math.abs(dx) > 6) geserTerakhir.current = Date.now();
    if (dx < -50) ke(idx + 1);
    else if (dx > 50) ke(idx - 1);
    else {
      setSeret(false);
      setDx(0);
    }
  };

  const aksi = (
    <>
      {d.aksi} <Ikon nama="kanan" />
    </>
  );

  return (
    <div className="pk-wrap">
      <div className="pk">
        <div
          className="pk-panggung"
          tabIndex={0}
          role="listbox"
          aria-label={t(
            "Usaha yang kamu danai. Pakai panah kiri dan kanan untuk melihat.",
            "What you funded. Use the left and right arrow keys to browse.",
          )}
          onPointerDown={onTurun}
          onPointerMove={onGerak}
          onPointerUp={onNaik}
          onPointerCancel={onNaik}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") ke(idx + 1);
            if (e.key === "ArrowLeft") ke(idx - 1);
          }}
        >
          {kartu.map((c, i) => {
            const r = i - idx;
            const a = Math.abs(r);
            return (
              <button
                key={c.id}
                type="button"
                role="option"
                aria-selected={r === 0}
                tabIndex={-1}
                className={`pk-kartu${c.mati ? " mati" : ""}${r === 0 ? "" : " belakang"}`}
                style={{
                  transform: `translateX(calc(-50% + ${r * JARAK + dx}px)) translateY(${r === 0 ? -20 : a * 16}px) rotate(${r * 6 + dx / 40}deg) scale(${r === 0 ? 1 : 0.9})`,
                  zIndex: 20 - a,
                  opacity: a > 2 ? 0 : 1,
                  background: c.latar,
                  transition: seret
                    ? "none"
                    : "transform .6s cubic-bezier(.2,.9,.3,1.2),opacity .3s",
                }}
                onClick={() => {
                  if (Date.now() - geserTerakhir.current < 300) return;
                  ke(i);
                }}
              >
                <span className="a">
                  <span className={`chip ${c.chip}`}>{c.status}</span>
                  <span className="kk b" style={{ opacity: 0.7 }}>
                    {c.jenis}
                  </span>
                </span>
                <b>{c.nama}</b>
                <small>{c.kota}</small>
                {/* biome-ignore lint/performance/noImgElement: a small static SVG */}
                <img src={c.ilus} alt="" />
              </button>
            );
          })}
        </div>
        <div className="pk-saku">
          <KulitSaku warna="ungu" />
          <div className={`pk-info ${idx % 2 ? "ganjil" : "genap"}`}>
            <div className="h">
              <b>{d.nama}</b>
              <span className="chip c-kaca">{d.status}</span>
            </div>
            <span className="s">{d.share}</span>
            <div className="pk-prog" aria-hidden="true">
              <i style={{ width: `${d.prog}%` }} />
            </div>
            <span className="s">{d.sub}</span>
            <div className="b2">
              <span className="kk" style={{ opacity: 0.85 }}>
                {t(
                  `${idx + 1} dari ${kartu.length}`,
                  `${idx + 1} of ${kartu.length}`,
                )}
              </span>
              {d.href ? (
                <Link className="wl-kaca" href={d.href}>
                  {aksi}
                </Link>
              ) : (
                <button type="button" className="wl-kaca" onClick={d.onBuka}>
                  {aksi}
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="pk-nav">
          <button
            type="button"
            className="p"
            onClick={() => ke(idx - 1)}
            aria-disabled={idx === 0}
            aria-label={t("Sebelumnya", "Previous")}
          >
            <Ikon nama="kembali" />
          </button>
          <div className="pk-titik">
            {kartu.map((c, i) => (
              <button
                key={c.id}
                type="button"
                className={i === idx ? "on" : undefined}
                onClick={() => ke(i)}
                aria-label={t(`Lihat ${c.nama}`, `Show ${c.nama}`)}
              />
            ))}
          </div>
          <button
            type="button"
            className="p"
            onClick={() => ke(idx + 1)}
            aria-disabled={idx === kartu.length - 1}
            aria-label={t("Berikutnya", "Next")}
          >
            <Ikon nama="kanan" />
          </button>
        </div>
      </div>
    </div>
  );
}
