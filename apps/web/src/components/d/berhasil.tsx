"use client";

import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { keBody } from "@/components/d/ke-body";
import { LogoTanda } from "@/components/d/logo";
import { hashShort, txUrl } from "@/lib/direct";
import { formatRupiah } from "@/lib/loan";

/** One line on the receipt, e.g. ["Ke", "BCA ·· 1234"]. */
export type BarisBukti = [label: string, nilai: string];

/** The colour of the badge, the glow and the stamp. */
export type WarnaBukti = "hijau" | "biru" | "pink";

const WARNA: Record<WarnaBukti, { w: string; wm: string; wt: string }> = {
  hijau: { w: "#89BC62", wm: "#E6F3DA", wt: "#4E8A2A" },
  biru: { w: "#407ADD", wm: "#E2ECFC", wt: "#2F66C8" },
  pink: { w: "#DD88C1", wm: "#FBE6F3", wt: "#A84C8A" },
};

/** The design's confetti: shape, x, rise, fall, turn, delay, length, colour, size. */
const KONFETI: [
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  string,
  number,
][] = [
  ["r", -88, -110, 254, -447, 14, 2019, "#407ADD", 8],
  ["c", -94, -92, 234, -542, 108, 1560, "#DD88C1", 8],
  ["p", 108, -83, 211, -555, 101, 1550, "#89BC62", 12],
  ["r", 122, 32, 429, 333, 138, 1620, "#F5C84B", 10],
  ["c", 39, -194, 174, -450, 24, 2060, "#FFFFFF", 8],
  ["p", 111, -165, 193, 657, 80, 1976, "#7FB2FF", 10],
  ["r", 59, -173, 134, -301, 76, 2037, "#407ADD", 8],
  ["c", -2, -168, 163, -320, 131, 1928, "#DD88C1", 12],
  ["p", -135, -99, 309, -602, 19, 2071, "#89BC62", 10],
  ["r", 67, -233, 77, 564, 127, 2093, "#F5C84B", 12],
  ["c", 95, -87, 187, 616, 16, 1562, "#FFFFFF", 10],
  ["p", 98, -130, 221, 405, 98, 2184, "#7FB2FF", 12],
  ["r", -139, -209, 107, -512, 15, 1723, "#407ADD", 12],
  ["c", 94, -101, 198, 301, 42, 1959, "#DD88C1", 10],
  ["p", -43, -152, 128, 621, 106, 1867, "#89BC62", 10],
  ["r", 111, -132, 164, -337, 59, 2174, "#F5C84B", 8],
  ["c", -127, -138, 216, 262, 37, 1929, "#FFFFFF", 10],
  ["p", 19, -204, 106, -493, 100, 1907, "#7FB2FF", 8],
  ["r", -50, -124, 236, -294, 53, 1951, "#407ADD", 8],
  ["c", -135, -98, 169, -534, 25, 1872, "#DD88C1", 8],
  ["p", 40, -123, 169, -584, 64, 1855, "#89BC62", 10],
  ["r", 71, -172, 106, 505, 123, 1819, "#F5C84B", 10],
  ["c", -122, -54, 260, 684, 41, 2028, "#FFFFFF", 10],
  ["p", -245, -59, 284, -648, 135, 1805, "#7FB2FF", 8],
  ["r", 232, 63, 434, 345, 91, 1728, "#407ADD", 10],
  ["c", 20, -228, 84, -672, 61, 1910, "#DD88C1", 8],
];

const TERSAMAR = "Rp•••••";

/**
 * The moment after money moves, from the design's "Transaction successful +
 * receipt" frames: a drawn badge with confetti and the amount counting up on
 * the left, a receipt printing out of a little printer on the right (under it
 * on a phone), and ways to share it. Shared by funding, paying, topping up
 * and withdrawing.
 */
export function TransaksiBerhasil({
  judul,
  jumlah,
  pesan,
  catatan,
  rincian,
  nomor,
  tombol,
  onTutup,
  label,
  cap,
  warna = "hijau",
  txHash,
  awam = false,
}: {
  /** Kept for older callers; the badge draws itself in place of a wait. */
  langsung?: boolean;
  judul?: string;
  jumlah: number;
  pesan: ReactNode;
  catatan?: ReactNode;
  rincian: BarisBukti[];
  /** Reference shown on the receipt, e.g. the transfer id. */
  nomor?: string;
  tombol: string;
  onTutup: () => void;
  /** The word over the amount, e.g. "Jumlah dibayar". */
  label?: string;
  /** The word stamped on the receipt. */
  cap?: string;
  warna?: WarnaBukti;
  /** The chain transaction behind it: linked to the explorer, with its hash. */
  txHash?: string | null;
  /** Plain words for a borrower: no hash, only "see the proof". */
  awam?: boolean;
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  const [waktu] = useState(() => new Date());
  const [n, setN] = useState(0);
  const [sembunyi, setSembunyi] = useState(false);
  const [bagiBuka, setBagiBuka] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const lanjut = useRef<HTMLButtonElement>(null);
  const bagiRef = useRef(bagiBuka);
  bagiRef.current = bagiBuka;
  const tutupRef = useRef(onTutup);
  tutupRef.current = onTutup;

  useEffect(() => {
    const fokus = window.setTimeout(
      () => lanjut.current?.focus({ preventScroll: true }),
      60,
    );
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (bagiRef.current) setBagiBuka(false);
      else tutupRef.current();
    };
    document.addEventListener("keydown", esc);
    const tenang = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    let interval = 0;
    let tunda = 0;
    if (tenang) setN(1);
    else
      tunda = window.setTimeout(() => {
        const t0 = Date.now();
        interval = window.setInterval(() => {
          const p = Math.min(1, (Date.now() - t0) / 900);
          setN(p);
          if (p >= 1) window.clearInterval(interval);
        }, 33);
      }, 1100);
    return () => {
      window.clearTimeout(fokus);
      window.clearTimeout(tunda);
      window.clearInterval(interval);
      document.removeEventListener("keydown", esc);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2200);
    return () => window.clearTimeout(id);
  }, [toast]);

  const judulTampil =
    judul ?? t("Transaksi berhasil", "Transaction successful");
  const labelTampil = label ?? t("Jumlah", "Amount");
  const capTampil = cap ?? t("BERHASIL", "SUCCESS");
  const tanggal = waktu.toLocaleString(bahasa === "en" ? "en-GB" : "id-ID", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const urlTx = txUrl(txHash);
  const semua: BarisBukti[] = [
    ...rincian,
    [t("Waktu", "Time"), tanggal],
    ...(urlTx && txHash && !awam
      ? ([[t("Hash transaksi", "Tx hash"), hashShort(txHash)]] as BarisBukti[])
      : []),
  ];
  const ref = nomor ? pendekNomor(nomor) : null;
  const samar = (nilai: string) =>
    sembunyi && /Rp/.test(nilai) ? TERSAMAR : nilai;
  const totalTeks = sembunyi ? TERSAMAR : formatRupiah(jumlah);
  const teks = [
    `${t("Bukti Lokartha", "Lokartha receipt")} · ${judulTampil}`,
    `${labelTampil}: ${totalTeks}`,
    ...semua.map(([k, v]) => `${k}: ${samar(v)}`),
    ...(ref ? [`Ref ${ref}`] : []),
    ...(urlTx
      ? [`${t("Bukti transaksi", "Transaction proof")}: ${urlTx}`]
      : []),
  ].join("\n");
  const w = WARNA[warna];
  const e = 1 - (1 - n) ** 3;

  const salin = async () => {
    setBagiBuka(false);
    try {
      await navigator.clipboard.writeText(teks);
      setToast(t("Isi bukti disalin", "Receipt copied"));
    } catch {
      setToast(t("Tidak bisa menyalin di sini", "Couldn't copy here"));
    }
  };
  const lain = async () => {
    try {
      if (navigator.share) {
        await navigator.share({ title: judulTampil, text: teks });
        return;
      }
    } catch {
      return;
    }
    setToast(
      t(
        "Perangkatmu tidak punya menu bagikan. Pakai pilihan di atas.",
        "Your device has no share menu. Use an option above.",
      ),
    );
  };
  const simpan = async () => {
    try {
      const blob = await gambarBukti({
        judul: judulTampil,
        label: labelTampil,
        jumlah: totalTeks,
        baris: semua.map(([k, v]) => [k, samar(v)] as BarisBukti),
        ref,
        cap: capTampil,
        warna: w.wt,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `bukti-lokartha-${ref ?? waktu.getTime()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      setToast(t("Gambar bukti tersimpan", "Receipt image saved"));
    } catch {
      setToast(
        t(
          "Tidak bisa menyimpan di sini. Coba Bagikan.",
          "Couldn't save here. Try Share instead.",
        ),
      );
    }
  };

  return keBody(
    <div
      className="sx-lapis"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sx-judul"
      aria-describedby="sx-sub"
      style={
        {
          "--sxw": w.w,
          "--sxw-muda": w.wm,
          "--sxw-tua": w.wt,
        } as CSSProperties
      }
    >
      <div className="sx-tirai" onClick={onTutup} aria-hidden="true" />
      <div className="sx-panggung">
        <div className="sx-kartu">
          <button
            type="button"
            className="sx-x"
            onClick={onTutup}
            aria-label={t("Tutup", "Close")}
          >
            ×
          </button>
          <div className="sx-kiri">
            <div className="sx-konfeti" aria-hidden="true">
              {KONFETI.map(([bentuk, x, up, fall, rot, dl, dur, bg, uk], i) => (
                <i
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed list
                  key={i}
                  className={`sx-k ${bentuk}`}
                  style={
                    {
                      "--x": `${x}px`,
                      "--up": `${up}px`,
                      "--fall": `${fall}px`,
                      "--rot": `${rot}deg`,
                      "--dl": `${dl}ms`,
                      "--dur": `${dur}ms`,
                    } as CSSProperties
                  }
                >
                  <b
                    style={{
                      background: bg,
                      width: uk,
                      height: bentuk === "r" ? uk / 2 : uk,
                    }}
                  />
                </i>
              ))}
            </div>
            <div className="sx-lencana" aria-hidden="true">
              <span className="sx-riak" />
              <span className="sx-riak r2" />
              <svg viewBox="0 0 112 112" focusable="false" aria-hidden="true">
                <circle className="bg" cx="56" cy="56" r="44" />
                <circle className="lingkar" cx="56" cy="56" r="50" />
                <path className="centang" d="M37 57l13 13 26-28" />
              </svg>
            </div>
            <h2 id="sx-judul" className="sx-muncul">
              {judulTampil}
            </h2>
            <p id="sx-sub" className="sx-sub sx-muncul">
              {pesan}
            </p>
            <p className="sx-lbl sx-muncul">{labelTampil}</p>
            <p className="sx-jumlah sx-muncul" aria-live="polite">
              {formatRupiah(Math.round(jumlah * e))}
            </p>
            <div className="sx-aksi sx-muncul">
              <button
                type="button"
                className="sx-btn utama"
                onClick={() => setBagiBuka(true)}
              >
                <Ikon nama="bagi" />
                {t("Bagikan bukti", "Share receipt")}
              </button>
              <div className="sx-baris2">
                <button type="button" className="sx-btn garis" onClick={simpan}>
                  <Ikon nama="unduh" />
                  {t("Simpan gambar", "Save image")}
                </button>
                <button type="button" className="sx-btn garis" onClick={salin}>
                  <Ikon nama="tautan" />
                  {t("Salin bukti", "Copy receipt")}
                </button>
              </div>
              {urlTx ? (
                <a
                  className="sx-btn garis"
                  href={urlTx}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Ikon nama="tautan" />
                  {awam
                    ? t("Lihat bukti transaksi", "See the transaction proof")
                    : t("Lihat transaksi di BaseScan", "View on BaseScan")}
                </a>
              ) : null}
              <label className="sx-cek">
                <input
                  type="checkbox"
                  checked={sembunyi}
                  onChange={(ev) => setSembunyi(ev.target.checked)}
                />
                {t(
                  "Sembunyikan nominal di bukti yang dibagikan",
                  "Hide amounts on the shared receipt",
                )}
              </label>
              <button
                ref={lanjut}
                type="button"
                className="sx-btn teks sx-fokus"
                onClick={onTutup}
              >
                {tombol}
              </button>
            </div>
          </div>
          <div className="sx-kanan">
            <div className="sx-printer" aria-hidden="true">
              <i />
            </div>
            <div className="sx-gulung">
              <section className="sx-struk" aria-label={t("Bukti", "Receipt")}>
                <div className="sx-struk-kepala">
                  <LogoTanda ukuran={20} />
                  Lokartha<span>{t("BUKTI", "RECEIPT")}</span>
                </div>
                <hr className="sx-putus" />
                <div className="sx-total">
                  <span style={{ color: "#5B6B8C" }}>{labelTampil}</span>
                  <b>{totalTeks}</b>
                </div>
                <hr className="sx-putus" />
                {semua.map(([k, v]) => (
                  <div key={k} className="sx-br">
                    <span>{k}</span>
                    {urlTx && txHash && v === hashShort(txHash) ? (
                      <a
                        className="sx-hash"
                        href={urlTx}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {v} ↗
                      </a>
                    ) : (
                      <span>{samar(v)}</span>
                    )}
                  </div>
                ))}
                <div className="sx-kode" aria-hidden="true" />
                {ref ? <p className="sx-ref">{ref}</p> : null}
                <span className="sx-cap" aria-hidden="true">
                  {capTampil}
                </span>
              </section>
            </div>
            {catatan ? <p className="sx-catatan">{catatan}</p> : null}
          </div>
          {bagiBuka ? (
            <>
              <div
                className="sx-tirai-lembar"
                onClick={() => setBagiBuka(false)}
                aria-hidden="true"
              />
              <div
                className="sx-lembar"
                role="dialog"
                aria-label={t("Bagikan bukti", "Share receipt")}
              >
                <div className="sx-lembar-h">
                  <b>{t("Bagikan bukti", "Share receipt")}</b>
                  <button
                    type="button"
                    className="sx-x"
                    style={{ position: "static" }}
                    onClick={() => setBagiBuka(false)}
                    aria-label={t(
                      "Tutup pilihan bagikan",
                      "Close share options",
                    )}
                  >
                    ×
                  </button>
                </div>
                <div className="sx-opsi-grid">
                  <a
                    className="sx-opsi"
                    href={`https://wa.me/?text=${encodeURIComponent(teks)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span style={{ background: "#25D366" }}>WA</span>WhatsApp
                  </a>
                  <a
                    className="sx-opsi"
                    href={`https://t.me/share/url?url=${encodeURIComponent(typeof window === "undefined" ? "" : window.location.origin)}&text=${encodeURIComponent(teks)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span style={{ background: "#2AABEE" }}>TG</span>Telegram
                  </a>
                  <a
                    className="sx-opsi"
                    href={`mailto:?subject=${encodeURIComponent(
                      `${t("Bukti Lokartha", "Lokartha receipt")}${ref ? ` ${ref}` : ""}`,
                    )}&body=${encodeURIComponent(teks)}`}
                  >
                    <span style={{ background: "#DD88C1" }}>
                      <Ikon nama="surat" />
                    </span>
                    Email
                  </a>
                  <button type="button" className="sx-opsi" onClick={salin}>
                    <span style={{ background: "#407ADD" }}>
                      <Ikon nama="tautan" />
                    </span>
                    {t("Salin", "Copy")}
                  </button>
                  <button type="button" className="sx-opsi" onClick={lain}>
                    <span style={{ background: "#0F1E3D" }}>
                      <Ikon nama="lainnya" />
                    </span>
                    {t("Lainnya", "More")}
                  </button>
                </div>
                <p
                  className="kk redup"
                  style={{ margin: "12px 0 0", textAlign: "center" }}
                >
                  {sembunyi
                    ? t(
                        "Nominal disembunyikan di yang kamu bagikan.",
                        "Amounts are hidden on what you share.",
                      )
                    : t(
                        "Siapa pun yang menerima bisa membaca bukti ini. Centang “Sembunyikan nominal” agar angkanya tetap privat.",
                        "Anyone you send it to can read this receipt. Tick “Hide amounts” to keep figures private.",
                      )}
                </p>
              </div>
            </>
          ) : null}
          {toast ? (
            <div className="sx-toast" role="status">
              {toast}
            </div>
          ) : null}
        </div>
      </div>
    </div>,
  );
}

function pendekNomor(id: string): string {
  const polos = id.replace(/-/g, "").toUpperCase();
  return polos.length > 12 ? `LKR-${polos.slice(0, 12)}` : `LKR-${polos}`;
}

/** Draws the receipt as a PNG, the same paper as on screen. */
async function gambarBukti(isi: {
  judul: string;
  label: string;
  jumlah: string;
  baris: BarisBukti[];
  ref: string | null;
  cap: string;
  warna: string;
}): Promise<Blob> {
  const S = 2;
  const W = 360;
  const H = 230 + isi.baris.length * 26;
  const canvas = document.createElement("canvas");
  canvas.width = W * S;
  canvas.height = H * S;
  const c = canvas.getContext("2d");
  if (!c) throw new Error("no canvas");
  c.scale(S, S);
  const huruf = getComputedStyle(document.body).fontFamily || "sans-serif";
  c.fillStyle = "#FFFDF6";
  bulat(c, 0, 0, W, H, 16);
  c.fill();
  c.fillStyle = "#0F1E3D";
  c.font = `800 18px ${huruf}`;
  c.textAlign = "left";
  c.fillText("Lokartha", 24, 40);
  c.font = `700 11px ${huruf}`;
  c.fillStyle = "#5B6B8C";
  c.textAlign = "right";
  c.fillText("RECEIPT", 336, 40);
  c.textAlign = "left";
  c.fillStyle = "#0F1E3D";
  c.font = `800 16px ${huruf}`;
  c.fillText(potong(c, isi.judul, 210), 24, 78);
  c.font = `400 13px ${huruf}`;
  c.fillStyle = "#5B6B8C";
  c.fillText(isi.label, 24, 112);
  c.textAlign = "right";
  c.fillStyle = "#0F1E3D";
  c.font = `800 22px ${huruf}`;
  c.fillText(isi.jumlah, 336, 114);
  c.strokeStyle = "#D3DAE6";
  c.lineWidth = 2;
  c.setLineDash([6, 5]);
  c.beginPath();
  c.moveTo(24, 140);
  c.lineTo(336, 140);
  c.stroke();
  c.setLineDash([]);
  isi.baris.forEach(([k, v], i) => {
    const y = 176 + i * 26;
    c.textAlign = "left";
    c.fillStyle = "#5B6B8C";
    c.font = `400 13px ${huruf}`;
    c.fillText(k, 24, y);
    c.textAlign = "right";
    c.fillStyle = "#0F1E3D";
    c.font = `700 13px ${huruf}`;
    c.fillText(potong(c, v, 190), 336, y);
  });
  if (isi.ref) {
    c.textAlign = "center";
    c.fillStyle = "#5B6B8C";
    c.font = `600 11px ui-monospace, Menlo, monospace`;
    c.fillText(isi.ref, 180, H - 28);
  }
  c.save();
  c.translate(290, 90);
  c.rotate((-12 * Math.PI) / 180);
  c.strokeStyle = isi.warna;
  c.lineWidth = 3;
  bulat(c, -46, -16, 92, 34, 8);
  c.stroke();
  c.fillStyle = isi.warna;
  c.font = `900 15px ${huruf}`;
  c.textAlign = "center";
  c.fillText(isi.cap, 0, 7);
  c.restore();
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("no png"))),
      "image/png",
    ),
  );
}

function potong(c: CanvasRenderingContext2D, teks: string, lebar: number) {
  if (c.measureText(teks).width <= lebar) return teks;
  let s = teks;
  while (s.length > 1 && c.measureText(`${s}…`).width > lebar)
    s = s.slice(0, -1);
  return `${s}…`;
}

function bulat(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}
