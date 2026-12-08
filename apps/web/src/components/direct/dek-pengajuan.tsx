"use client";

import { type PointerEvent, useEffect, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";

/** One request in the deck, already worded for the card. */
export interface KartuDek {
  id: string;
  jenis: string;
  chip: string;
  latar: string;
  ilus: string;
  nama: string;
  info: string;
  nominal: string;
  lama: string;
  /** 0–100. */
  persen: number;
  terkumpul: string;
  sisa: string;
  catatan: string;
  /** What a share of {@link CONTOH} is likely to bring back. */
  est: string;
}

const KUNCI_SIMPAN = "lokartha-simpan-pengajuan";

/** Requests the lender saved on this device. */
function bacaSimpan(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(KUNCI_SIMPAN) ?? "{}");
  } catch {
    return {};
  }
}

/** The saved requests, kept per device; shared by the deck and its count. */
export function useSimpanan() {
  const [simpan, setSimpan] = useState<Record<string, boolean>>({});
  useEffect(() => setSimpan(bacaSimpan()), []);
  const tandai = (id: string) =>
    setSimpan((lama) => {
      const baru = { ...lama, [id]: true };
      try {
        localStorage.setItem(KUNCI_SIMPAN, JSON.stringify(baru));
      } catch {}
      return baru;
    });
  return {
    simpan,
    tandai,
    jumlah: Object.values(simpan).filter(Boolean).length,
  };
}

/**
 * The swipe deck from the design's Explore frames. Right (or →, or the
 * heart) saves the top request, left (or ←) skips it; both send it to the
 * back. Nothing is funded here: "Lihat & danai" opens the request.
 */
export function DekPengajuan({
  kartu,
  simpan,
  onSimpan,
  onBuka,
  onAtas,
  contoh,
}: {
  kartu: KartuDek[];
  simpan: Record<string, boolean>;
  onSimpan: (id: string, nama: string) => void;
  onBuka: (id: string) => void;
  /** Told which request is on top, e.g. for the desktop details column. */
  onAtas?: (id: string | null) => void;
  /** The example share the estimate is for, e.g. "Rp500 rb". */
  contoh: string;
}) {
  const t = useT();
  const [urut, setUrut] = useState<string[]>(() => kartu.map((k) => k.id));
  const [dx, setDx] = useState(0);
  const [seret, setSeret] = useState(false);
  const [terbang, setTerbang] = useState<1 | -1 | null>(null);
  const [reset, setReset] = useState<string | null>(null);
  const [ke, setKe] = useState(0);
  const turun = useRef<number | null>(null);

  // New or gone requests: keep the order the lender has, add new ones last.
  const ids = kartu.map((k) => k.id).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the ids
  useEffect(() => {
    setUrut((lama) => {
      const ada = new Set(kartu.map((k) => k.id));
      const tetap = lama.filter((id) => ada.has(id));
      return [
        ...tetap,
        ...kartu.map((k) => k.id).filter((id) => !tetap.includes(id)),
      ];
    });
  }, [ids]);

  const vis = urut.filter((id) => kartu.some((k) => k.id === id));
  const atas = vis[0] ?? null;
  useEffect(() => onAtas?.(atas), [atas, onAtas]);

  const lempar = (arah: 1 | -1) => {
    if (!atas || terbang) return;
    const k = kartu.find((x) => x.id === atas);
    if (arah > 0 && k) onSimpan(k.id, k.nama);
    setTerbang(arah);
    setDx(0);
    setSeret(false);
    setTimeout(() => {
      setUrut((u) => [...u.filter((x) => x !== atas), atas]);
      setTerbang(null);
      setReset(atas);
      setKe((n) => n + 1);
      setTimeout(() => setReset(null), 60);
    }, 340);
  };

  const onTurun = (e: PointerEvent<HTMLDivElement>) => {
    turun.current = e.clientX;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
  };
  const onGerak = (e: PointerEvent) => {
    if (turun.current === null) return;
    setSeret(true);
    setDx(e.clientX - turun.current);
  };
  const onNaik = () => {
    if (turun.current === null) return;
    turun.current = null;
    if (dx > 90) lempar(1);
    else if (dx < -90) lempar(-1);
    else {
      setSeret(false);
      setDx(0);
    }
  };

  return (
    <>
      <section
        className="dek"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the deck takes arrow keys
        tabIndex={0}
        aria-roledescription={t("tumpukan kartu", "card deck")}
        aria-label={t(
          "Pengajuan pendanaan. Panah kiri melewati, panah kanan menyimpan.",
          "Funding requests. Left arrow skips, right arrow saves.",
        )}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") lempar(-1);
          if (e.key === "ArrowRight") lempar(1);
        }}
      >
        {kartu
          .filter((k) => vis.includes(k.id))
          .map((k) => {
            let r = vis.indexOf(k.id);
            const top = r === 0;
            if (terbang && !top) r -= 1;
            const tf =
              top && terbang
                ? `translateX(${terbang * 560}px) translateY(-40px) rotate(${terbang * 28}deg)`
                : top
                  ? `translateX(${dx}px) rotate(${dx / 16}deg)`
                  : `translateY(${Math.min(r, 3) * 16}px) scale(${1 - Math.min(r, 3) * 0.05})`;
            const tanpaGerak = (top && seret) || reset === k.id;
            const capO = terbang ? 1 : Math.min(1, Math.abs(dx) / 90);
            return (
              <div
                key={k.id}
                className="dek-kartu"
                aria-hidden={!top}
                style={{
                  transform: tf,
                  zIndex: 40 - r,
                  opacity: r > 2 ? 0 : 1,
                  transition: tanpaGerak
                    ? "none"
                    : "transform .4s cubic-bezier(.2,.8,.3,1),opacity .3s",
                }}
                onPointerDown={top ? onTurun : undefined}
                onPointerMove={top ? onGerak : undefined}
                onPointerUp={top ? onNaik : undefined}
                onPointerCancel={top ? onNaik : undefined}
              >
                <div className="dek-atas" style={{ background: k.latar }}>
                  {/* biome-ignore lint/performance/noImgElement: small static SVGs */}
                  <img className="aw" src="/d/awan-1.svg" alt="" />
                  {/* biome-ignore lint/performance/noImgElement: small static SVGs */}
                  <img className="il" src={k.ilus} alt="" />
                  <span className={`chip ${k.chip}`}>{k.jenis}</span>
                  <span
                    className={simpan[k.id] ? "dek-hati on" : "dek-hati"}
                    role="img"
                    aria-label={
                      simpan[k.id]
                        ? t("Disimpan", "Saved")
                        : t("Belum disimpan", "Not saved")
                    }
                  >
                    <Ikon nama="hati" />
                  </span>
                </div>
                {top && (dx > 20 || terbang === 1) ? (
                  <span className="dek-cap kanan" style={{ opacity: capO }}>
                    {t("SIMPAN", "SAVE")}
                  </span>
                ) : null}
                {top && (dx < -20 || terbang === -1) ? (
                  <span className="dek-cap kiri" style={{ opacity: capO }}>
                    {t("LEWATI", "SKIP")}
                  </span>
                ) : null}
                <div className="dek-isi">
                  <span className="nm">{k.nama}</span>
                  <span className="kk redup">{k.info}</span>
                  <span className="ang">
                    <span className="n">{k.nominal}</span>
                    <span className="k redup">{k.lama}</span>
                  </span>
                  <span className="prog">
                    <i style={{ width: `${k.persen}%` }} />
                  </span>
                  <span
                    style={{ display: "flex", justifyContent: "space-between" }}
                    className="kk"
                  >
                    <span>{k.terkumpul}</span>
                    <span className="b">{k.sisa}</span>
                  </span>
                  <span className="k">{k.catatan}</span>
                  <span className="est">
                    <span className="redup">
                      {t(`Kalau kamu danai ${contoh}`, `If you fund ${contoh}`)}
                    </span>
                    <b>{k.est}</b>
                  </span>
                </div>
              </div>
            );
          })}
        {vis.length === 0 ? (
          <div className="dek-kosong">
            <b>
              {t(
                "Tidak ada pengajuan di saringan ini",
                "No requests in this filter",
              )}
            </b>
            <span className="k redup">
              {t("Coba jenis pinjaman lain.", "Try another loan type.")}
            </span>
          </div>
        ) : null}
      </section>
      <div className="dek-tombol">
        <button
          type="button"
          className="bulat"
          onClick={() => lempar(-1)}
          aria-label={t("Lewati pengajuan ini", "Skip this request")}
        >
          <Ikon nama="kembali" />
        </button>
        <button
          type="button"
          className="btn"
          style={{ minWidth: 150 }}
          disabled={!atas}
          onClick={() => atas && onBuka(atas)}
        >
          {t("Lihat & danai", "View & fund")}
        </button>
        <button
          type="button"
          className="bulat hati"
          onClick={() => lempar(1)}
          aria-label={t("Simpan ke daftar pilihan", "Save to shortlist")}
        >
          <Ikon nama="hati" />
        </button>
      </div>
      <p className="kk redup" style={{ textAlign: "center", margin: 0 }}>
        {vis.length
          ? t(
              `${(ke % vis.length) + 1} dari ${vis.length}`,
              `${(ke % vis.length) + 1} of ${vis.length}`,
            )
          : t("0 dari 0", "0 of 0")}{" "}
        ·{" "}
        {t(
          "Geser kanan untuk simpan, kiri untuk lewati. Belum ada uang yang keluar sebelum kamu konfirmasi.",
          "Swipe right to save, left to skip. Nothing is funded until you confirm.",
        )}
      </p>
    </>
  );
}
