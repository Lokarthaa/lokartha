"use client";

import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { formatRupiah } from "@/lib/loan";

/** One line on the receipt, e.g. ["Ke", "BCA ·· 1234"]. */
export type BarisBukti = [label: string, nilai: string];

const PERCIK = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
/** How long the "processing" ring turns before the check is drawn. */
const LAMA_PROSES = 1100;

/**
 * The moment after money moves: a short "processing" ring, then a drawn
 * check and a receipt that can be shared as a picture. Shared by funding,
 * paying, topping up and withdrawing.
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
  langsung = false,
}: {
  /** Skip the processing ring (previews). */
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
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  const [selesai, setSelesai] = useState(langsung);
  const [waktu] = useState(() => new Date());
  const [bagi, setBagi] = useState<"siap" | "membuat" | "tersimpan">("siap");
  useEffect(() => {
    const cepat = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const timer = window.setTimeout(
      () => setSelesai(true),
      cepat ? 0 : LAMA_PROSES,
    );
    return () => window.clearTimeout(timer);
  }, []);

  const judulTampil =
    judul ?? t("Transaksi berhasil", "Transaction successful");
  const tanggal = waktu.toLocaleString(bahasa === "en" ? "en-GB" : "id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const semua: BarisBukti[] = [
    ...rincian,
    [t("Waktu", "Time"), tanggal],
    ...(nomor
      ? ([
          [t("No. transaksi", "Reference"), pendekNomor(nomor)],
        ] as BarisBukti[])
      : []),
  ];

  const bagikan = async () => {
    setBagi("membuat");
    try {
      const blob = await gambarBukti({
        judul: judulTampil,
        jumlah: formatRupiah(jumlah),
        baris: semua,
        kaki: t(
          "Bukti ini dibuat oleh Lokartha.",
          "This receipt was made by Lokartha.",
        ),
      });
      const nama = `bukti-lokartha-${waktu.getTime()}.png`;
      const file = new File([blob], nama, { type: "image/png" });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: judulTampil });
        setBagi("siap");
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = nama;
      a.click();
      URL.revokeObjectURL(url);
      setBagi("tersimpan");
    } catch {
      // Closing the share sheet lands here too; nothing to report.
      setBagi("siap");
    }
  };

  return (
    <div
      className="berhasil-latar"
      role="dialog"
      aria-modal="true"
      aria-labelledby="berhasil-judul"
      aria-busy={!selesai}
    >
      <div className={selesai ? "berhasil-kartu" : "berhasil-kartu proses"}>
        {selesai ? (
          <>
            <svg
              className="berhasil-centang"
              viewBox="0 0 52 52"
              aria-hidden="true"
              focusable="false"
            >
              <circle className="lingkar" cx="26" cy="26" r="24" />
              <path className="tanda" d="M14 27l8 8 16-17" />
            </svg>
            <div className="berhasil-percik" aria-hidden="true">
              {PERCIK.map((i) => (
                <i key={`percik-${i}`} style={{ "--i": i } as CSSProperties} />
              ))}
            </div>
            <h2 id="berhasil-judul">{judulTampil}</h2>
            <p className="berhasil-angka">{formatRupiah(jumlah)}</p>
            <p>{pesan}</p>
            <dl className="berhasil-bukti">
              {semua.map(([label, nilai]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{nilai}</dd>
                </div>
              ))}
            </dl>
            {catatan ? <p className="kk redup">{catatan}</p> : null}
            <div className="berhasil-aksi">
              <button
                type="button"
                className="button btn btn-garis btn-lebar"
                disabled={bagi === "membuat"}
                onClick={bagikan}
              >
                <Ikon nama="kirim" />
                {bagi === "tersimpan"
                  ? t("Gambar tersimpan", "Picture saved")
                  : t("Bagikan bukti", "Share receipt")}
              </button>
              <button
                type="button"
                className="button primary btn btn-lebar"
                onClick={onTutup}
              >
                {tombol}
              </button>
            </div>
          </>
        ) : (
          <>
            <span className="berhasil-putar" aria-hidden="true" />
            <h2 id="berhasil-judul">
              {t("Memproses transaksi…", "Processing…")}
            </h2>
            <p className="berhasil-angka">{formatRupiah(jumlah)}</p>
          </>
        )}
      </div>
    </div>
  );
}

function pendekNomor(id: string): string {
  const polos = id.replace(/-/g, "").toUpperCase();
  return polos.length > 12 ? `LKR-${polos.slice(0, 12)}` : `LKR-${polos}`;
}

/** Draws the receipt as a PNG, the same content as on screen. */
async function gambarBukti(isi: {
  judul: string;
  jumlah: string;
  baris: BarisBukti[];
  kaki: string;
}): Promise<Blob> {
  const W = 1080;
  const H = 520 + isi.baris.length * 96 + 160;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  if (!c) throw new Error("no canvas");
  const huruf = getComputedStyle(document.body).fontFamily || "sans-serif";

  const langit = c.createLinearGradient(0, 0, 0, 360);
  langit.addColorStop(0, "#3b6fd8");
  langit.addColorStop(1, "#8fb3f0");
  c.fillStyle = langit;
  c.fillRect(0, 0, W, H);
  c.fillStyle = "#ffffff";
  bulat(c, 60, 140, W - 120, H - 200, 48);
  c.fill();

  c.fillStyle = "#ffffff";
  c.font = `700 52px ${huruf}`;
  c.textAlign = "left";
  c.fillText("Lokartha", 60, 96);

  c.fillStyle = "#1a7f4b";
  c.beginPath();
  c.arc(W / 2, 250, 64, 0, Math.PI * 2);
  c.fill();
  c.strokeStyle = "#ffffff";
  c.lineWidth = 12;
  c.lineCap = "round";
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(W / 2 - 28, 252);
  c.lineTo(W / 2 - 6, 274);
  c.lineTo(W / 2 + 30, 232);
  c.stroke();

  c.textAlign = "center";
  c.fillStyle = "#14181e";
  c.font = `600 40px ${huruf}`;
  c.fillText(isi.judul, W / 2, 380);
  c.font = `700 76px ${huruf}`;
  c.fillText(isi.jumlah, W / 2, 470);

  let y = 560;
  for (const [label, nilai] of isi.baris) {
    c.strokeStyle = "#e6e9ef";
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(110, y - 50);
    c.lineTo(W - 110, y - 50);
    c.stroke();
    c.font = `400 32px ${huruf}`;
    c.fillStyle = "#6b7280";
    c.textAlign = "left";
    c.fillText(label, 110, y);
    c.font = `600 32px ${huruf}`;
    c.fillStyle = "#14181e";
    c.textAlign = "right";
    c.fillText(potong(c, nilai, W - 520), W - 110, y);
    y += 96;
  }
  c.font = `400 28px ${huruf}`;
  c.fillStyle = "#6b7280";
  c.textAlign = "center";
  c.fillText(isi.kaki, W / 2, H - 100);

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
