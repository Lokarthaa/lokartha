"use client";

import {
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useT } from "./bahasa";
import { Ikon } from "./ikon";
import { LogoTanda } from "./logo";

/** One of the three cards peeking out of the wallet pocket. */
export interface KartuKantong {
  judul: string;
  kecil?: string;
  merek: ReactNode;
  nomor: string;
  /** Read out for the card button. */
  label: string;
  /** The line under the balance while this card is picked. */
  ket: string;
}

const rupiah = (n: number): string =>
  `Rp ${Math.round(n).toLocaleString("id-ID")}`;

/** Counts the shown figure from `dari` to `ke` over a second, easing out. */
function useAngkaJalan(ke: number): number {
  const [tampil, setTampil] = useState(0);
  const terakhir = useRef(0);
  useEffect(() => {
    const dari = terakhir.current;
    terakhir.current = ke;
    const tenang = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (tenang || dari === ke) {
      setTampil(ke);
      return;
    }
    let interval = 0;
    const tunda = window.setTimeout(
      () => {
        const t0 = Date.now();
        interval = window.setInterval(() => {
          const p = Math.min(1, (Date.now() - t0) / 1000);
          setTampil(dari + (ke - dari) * (1 - (1 - p) ** 3));
          if (p >= 1) window.clearInterval(interval);
        }, 33);
      },
      dari === 0 ? 450 : 350,
    );
    return () => {
      window.clearTimeout(tunda);
      window.clearInterval(interval);
    };
  }, [ke]);
  return tampil;
}

/**
 * The wallet pocket from the design: three cards stacked in a stitched blue
 * pocket (bank for withdrawals, QRIS for top-ups, the Lokartha card), and the
 * balance printed on the pocket with its own buttons.
 */
export function KantongDompet({
  kartu,
  saldo,
  sembunyi,
  onSembunyi,
  onIsi,
  onTarik,
  mini = false,
  awal = 2,
  aksi,
}: {
  /** Links in place of the top-up and withdraw buttons. */
  aksi?: ReactNode;
  kartu: [KartuKantong, KartuKantong, KartuKantong];
  saldo: number;
  sembunyi: boolean;
  onSembunyi: () => void;
  onIsi?: () => void;
  onTarik?: () => void;
  /** The smaller pocket on the lender's Home. */
  mini?: boolean;
  awal?: 0 | 1 | 2;
}) {
  const t = useT();
  /** Card indices from the back of the pocket to the front. */
  const [urut, setUrut] = useState<number[]>(() => [
    ...[0, 1, 2].filter((i) => i !== awal),
    awal,
  ]);
  const pilih = urut[urut.length - 1] ?? awal;
  /** The front card pulled up out of the pocket to read it. */
  const [keluar, setKeluar] = useState(false);
  /** The card being swapped to the front, while it is out of the pocket. */
  const [terbang, setTerbang] = useState<number | null>(null);
  const [seret, setSeret] = useState<{ i: number; dy: number } | null>(null);
  const awalY = useRef<number | null>(null);
  const baruSeret = useRef(0);
  const waktu = useRef<number[]>([]);
  const angka = useAngkaJalan(saldo);
  useEffect(() => () => waktu.current.forEach(clearTimeout), []);

  /** Lifts a back card out, then slides it in at the front. */
  const tukar = (i: number) => {
    if (terbang !== null) return;
    if (i === pilih) {
      setKeluar((v) => !v);
      return;
    }
    setKeluar(false);
    setTerbang(i);
    waktu.current.push(
      window.setTimeout(() => {
        setUrut((u) => [...u.filter((x) => x !== i), i]);
        waktu.current.push(window.setTimeout(() => setTerbang(null), 260));
      }, 300),
    );
  };

  const onTurun = (i: number) => (e: PointerEvent<HTMLButtonElement>) => {
    awalY.current = e.clientY;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
  };
  const onGerak = (i: number) => (e: PointerEvent) => {
    if (awalY.current === null) return;
    const dy = e.clientY - awalY.current;
    if (Math.abs(dy) > 6) setSeret({ i, dy: Math.max(-140, Math.min(60, dy)) });
  };
  const onNaik = (i: number) => () => {
    awalY.current = null;
    if (!seret) return;
    baruSeret.current = Date.now();
    const { dy } = seret;
    setSeret(null);
    if (i === pilih) {
      if (dy < -30) setKeluar(true);
      else if (dy > 20) setKeluar(false);
    } else if (dy < -30) tukar(i);
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would add its own frame
    <div
      className={mini ? "wl wl-mini" : "wl"}
      role="group"
      aria-label={t("Dompetmu", "Your balance")}
    >
      {kartu.map((k, i) => {
        const slot = urut.indexOf(i);
        const depan = i === pilih;
        const ditarik = seret?.i === i ? seret.dy : 0;
        const naik =
          terbang === i
            ? " - var(--kh) * 0.78"
            : depan && keluar
              ? " - var(--kh) * 0.62"
              : "";
        const putar = terbang === i ? -5 : ditarik / -30;
        return (
          <button
            key={k.label}
            type="button"
            className={`wl-kartu k${i}${depan ? " on" : ""}${terbang === i ? " terbang" : ""}`}
            aria-pressed={depan}
            aria-label={
              depan
                ? `${k.label}. ${keluar ? t("Ketuk untuk masukkan", "Tap to put back") : t("Ketuk untuk keluarkan", "Tap to pull out")}`
                : `${k.label}. ${t("Ketuk untuk pakai kartu ini", "Tap to use this card")}`
            }
            style={{
              top: 0,
              zIndex: terbang === i ? 4 : slot + 1,
              transform: `translateY(calc(var(--kt) * ${slot}${naik} + ${ditarik}px)) rotate(${putar}deg)`,
              transition: seret?.i === i ? "none" : undefined,
            }}
            onPointerDown={onTurun(i)}
            onPointerMove={onGerak(i)}
            onPointerUp={onNaik(i)}
            onPointerCancel={onNaik(i)}
            onClick={() => {
              if (Date.now() - baruSeret.current < 300) return;
              tukar(i);
            }}
          >
            <span className="wl-baris">
              {i === 2 ? (
                <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <LogoTanda ukuran={22} />
                  {k.judul}
                </span>
              ) : (
                <span>
                  {k.judul} {k.kecil ? <small>{k.kecil}</small> : null}
                </span>
              )}
              <span
                className="wl-merek"
                style={
                  i === 2 ? { fontStyle: "normal", fontSize: 14 } : undefined
                }
              >
                {k.merek}
              </span>
            </span>
            <span className="wl-no">{k.nomor}</span>
          </button>
        );
      })}
      <div className="wl-saku">
        <KulitSaku />
        <div className="wl-isi">
          <span className="lbl2">{t("Total saldo", "Total balance")}</span>
          <span className="wl-angka" aria-live="polite">
            {sembunyi ? "Rp ••••••" : rupiah(angka)}
            <small>IDR</small>
          </span>
          {mini ? null : <span className="wl-ket">{kartu[pilih]?.ket}</span>}
          <div className={mini ? "wl-aksi wl-bawah" : "wl-aksi"}>
            {mini ? <span className="wl-ket">{kartu[pilih]?.ket}</span> : null}
            {aksi}
            {onIsi ? (
              <button type="button" className="wl-kaca" onClick={onIsi}>
                <Ikon nama="tambah" />
                {t("Isi saldo", "Add balance")}
              </button>
            ) : null}
            {onTarik ? (
              <button
                type="button"
                className="wl-kaca bulat"
                style={{ marginLeft: "auto" }}
                onClick={onTarik}
                aria-label={t("Tarik ke rekening", "Withdraw to bank")}
              >
                <Ikon nama="bank" />
              </button>
            ) : null}
            <button
              type="button"
              className="wl-kaca bulat"
              style={onTarik ? undefined : { marginLeft: "auto" }}
              onClick={onSembunyi}
              aria-label={
                sembunyi
                  ? t("Tampilkan saldo", "Show balance")
                  : t("Sembunyikan saldo", "Hide balance")
              }
              aria-pressed={sembunyi}
            >
              <Ikon nama="mata" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const BENTUK =
  "M0 30 Q0 8 22 8 L112 8 Q175 40 238 8 L328 8 Q350 8 350 30 L350 150 Q350 180 318 180 L32 180 Q0 180 0 150Z";
const WARNA_SAKU = {
  biru: ["#5C93F0", "#2F66C8", "#1B3C8F"],
  ungu: ["#E59AC9", "#B07CC9", "#6E56B8"],
} as const;

/** The stitched leather pocket the cards slide into, as the design draws it. */
export function KulitSaku({ warna = "biru" }: { warna?: "biru" | "ungu" }) {
  const id = useId().replace(/:/g, "");
  const [a, b2, c] = WARNA_SAKU[warna];
  return (
    <svg
      className="kulit"
      viewBox="0 0 350 180"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`g${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={a} />
          <stop offset=".55" stopColor={b2} />
          <stop offset="1" stopColor={c} />
        </linearGradient>
        <filter id={`t${id}`} x="0" y="0" width="100%" height="100%">
          <feTurbulence
            type="fractalNoise"
            baseFrequency="1.1"
            numOctaves={3}
            seed={7}
          />
          <feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 .22 0" />
          <feComposite in2="SourceGraphic" operator="in" />
        </filter>
        <radialGradient id={`s${id}`} cx=".25" cy="-.1" r="1.1">
          <stop offset="0" stopColor="#fff" stopOpacity=".38" />
          <stop offset=".55" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`b${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset=".7" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity=".28" />
        </linearGradient>
      </defs>
      <path d={BENTUK} fill={`url(#g${id})`} />
      <path d={BENTUK} fill="#000" filter={`url(#t${id})`} />
      <path d={BENTUK} fill={`url(#s${id})`} />
      <path d={BENTUK} fill={`url(#b${id})`} />
      <path
        d="M12 34 Q12 18 28 18 L110 18 Q175 52 240 18 L322 18 Q338 18 338 34 L338 148 Q338 168 316 168 L34 168 Q12 168 12 148Z"
        fill="none"
        stroke="rgba(255,255,255,.42)"
        strokeWidth="1.6"
        strokeDasharray="5 4"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22 8.6 L112 8.6 Q175 40.6 238 8.6 L328 8.6"
        fill="none"
        stroke="rgba(255,255,255,.55)"
        strokeWidth="1.4"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
