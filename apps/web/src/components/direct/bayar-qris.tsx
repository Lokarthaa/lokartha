"use client";

import { type QrisInfo, readQris } from "@lokartha/shared";
import jsQR from "jsqr";
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { keBody } from "@/components/d/ke-body";
import { errorMessage } from "@/lib/api";
import { formatRupiah } from "@/lib/loan";

/** Bank Indonesia's cap on one QRIS payment. */
const BATAS_QRIS = 10_000_000;
const SEKALI_TAHAN = 900;

/** Reads a QR code from an image or video frame drawn on a canvas. */
function bacaGambar(
  source: CanvasImageSource,
  width: number,
  height: number,
): string | null {
  if (!width || !height) return null;
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1024 / Math.max(width, height));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return jsQR(image.data, image.width, image.height)?.data ?? null;
}

type Langkah = "scan" | "bayar" | "proses";

/**
 * Scan to pay, laid out like an e-wallet (OKX Pay's Scan to Pay): a
 * full-screen camera with a frame, then a sheet with the shop, the amount
 * (set by a dynamic code, typed for a static one), where the money comes
 * from, and a button held down to pay. A failed payment leaves the saldo
 * as it was.
 */
export function BayarQris({
  saldo,
  simulasi,
  onBayar,
  onBatal,
}: {
  saldo: number;
  /** No shop is paid: the saldo only goes down, and the screens say so. */
  simulasi: boolean;
  /** Pays; throws when the payment did not go through. */
  onBayar: (input: {
    payload: string;
    amount: number;
    toko: QrisInfo;
  }) => Promise<void>;
  onBatal: () => void;
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  const [langkah, setLangkah] = useState<Langkah>("scan");
  const [payload, setPayload] = useState<string | null>(null);
  const [amt, setAmt] = useState("");
  const [salahScan, setSalahScan] = useState<string | null>(null);
  const [gagal, setGagal] = useState<string | null>(null);
  const [kameraMati, setKameraMati] = useState(false);
  const [senter, setSenter] = useState<boolean | null>(null);
  const [tempel, setTempel] = useState(false);
  const [teks, setTeks] = useState("");
  const [dapat, setDapat] = useState(false);
  const [tahan, setTahan] = useState(false);
  const [goyang, setGoyang] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const jalur = useRef<MediaStreamTrack | null>(null);
  const tahanId = useRef(0);
  const turun = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const toko = payload ? readQris(payload) : null;

  const pakai = (isi: string | null) => {
    const info = isi ? readQris(isi) : null;
    if (!isi || !info) {
      setSalahScan(
        isi
          ? t(
              "Kode ini bukan QRIS. Coba kode lain.",
              "That isn't a QRIS code. Try another one.",
            )
          : t(
              "Kode QR belum terbaca. Coba lagi.",
              "No QR code found. Try again.",
            ),
      );
      return;
    }
    setSalahScan(null);
    setDapat(true);
    navigator.vibrate?.(30);
    window.setTimeout(() => {
      setDapat(false);
      setPayload(isi.trim());
      setAmt(info.amount ? String(info.amount) : "");
      setGagal(null);
      setLangkah("bayar");
    }, 350);
  };
  const terbaru = useRef(pakai);
  terbaru.current = pakai;

  // The camera runs while the scanner is in front; a frame is read a few
  // times a second until a QRIS code turns up.
  useEffect(() => {
    if (langkah !== "scan") return;
    let stream: MediaStream | null = null;
    let timer = 0;
    let selesai = false;
    if (!navigator.mediaDevices?.getUserMedia) {
      setKameraMati(true);
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then((s) => {
        stream = s;
        if (selesai || !video.current) return;
        setKameraMati(false);
        const track = s.getVideoTracks()[0] ?? null;
        jalur.current = track;
        const bisa = track?.getCapabilities?.() as
          | { torch?: boolean }
          | undefined;
        setSenter(bisa?.torch ? false : null);
        video.current.srcObject = s;
        void video.current.play();
        timer = window.setInterval(() => {
          const el = video.current;
          if (!el || el.readyState < 2) return;
          const isi = bacaGambar(el, el.videoWidth, el.videoHeight);
          if (isi && readQris(isi)) {
            window.clearInterval(timer);
            terbaru.current(isi);
          }
        }, 250);
      })
      .catch(() => setKameraMati(true));
    return () => {
      selesai = true;
      window.clearInterval(timer);
      jalur.current = null;
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
  }, [langkah]);

  // The page behind does not scroll while this is open.
  useEffect(() => {
    const lama = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = lama;
    };
  }, []);

  const nyalakanSenter = async () => {
    const track = jalur.current;
    if (!track || senter === null) return;
    try {
      await track.applyConstraints({
        advanced: [{ torch: !senter } as MediaTrackConstraintSet],
      });
      setSenter(!senter);
    } catch {
      setSenter(null);
    }
  };

  const bacaTempel = async () => {
    try {
      const isi = await navigator.clipboard.readText();
      if (isi && readQris(isi)) return pakai(isi);
    } catch {
      // No clipboard access: type or paste it in the field instead.
    }
    setTempel(true);
  };

  const n = Number(amt || 0);
  const tetap = toko?.amount != null;
  const cek = (): string => {
    if (!n) return t("Isi nominal.", "Enter an amount.");
    if (n > BATAS_QRIS)
      return t(
        `QRIS paling banyak ${formatRupiah(BATAS_QRIS)} sekali bayar.`,
        `QRIS allows at most ${formatRupiah(BATAS_QRIS)} per payment.`,
      );
    if (n > saldo)
      return t(
        `Saldo belum cukup (${formatRupiah(saldo)}). Isi saldo dulu.`,
        `Not enough balance (${formatRupiah(saldo)}). Top up first.`,
      );
    return "";
  };
  const salah = cek();

  const tekan = (d: string) => {
    if (tetap || langkah !== "bayar") return;
    let a = amt;
    if (d === "del") a = a.slice(0, -1);
    else if (d === "000") a = a ? `${a}000` : "";
    else a += d;
    a = a.replace(/^0+/, "");
    if (a.length > 9) return;
    setAmt(a);
    setGagal(null);
  };
  const tolak = () => {
    setGoyang(true);
    window.setTimeout(() => setGoyang(false), 450);
  };
  const konfirmasi = async () => {
    if (salah || !payload || !toko) return tolak();
    setLangkah("proses");
    setGagal(null);
    try {
      await onBayar({ payload, amount: n, toko });
    } catch (cause) {
      setGagal(
        `${bahasa === "en" ? errorMessage(cause, "en") : errorMessage(cause)} ${t(
          "Saldomu tidak terpotong.",
          "Your balance wasn't charged.",
        )}`,
      );
      setLangkah("bayar");
    }
  };
  const mulaiTahan = (e: PointerEvent<HTMLButtonElement>) => {
    turun.current = Date.now();
    if (salah) return tolak();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    setTahan(true);
    window.clearTimeout(tahanId.current);
    tahanId.current = window.setTimeout(() => {
      setTahan(false);
      void konfirmasi();
    }, SEKALI_TAHAN);
  };
  const lepas = () => {
    if (!tahan) return;
    window.clearTimeout(tahanId.current);
    setTahan(false);
    setGagal(
      t(
        "Tahan terus sampai tombolnya penuh.",
        "Keep holding until the button fills up.",
      ),
    );
  };
  const scanLagi = () => {
    setPayload(null);
    setAmt("");
    setGagal(null);
    setLangkah("scan");
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") return langkah === "bayar" ? scanLagi() : onBatal();
    if (langkah !== "bayar" || (e.target as HTMLElement).tagName === "INPUT")
      return;
    if (/^[0-9]$/.test(e.key)) tekan(e.key);
    else if (e.key === "Backspace") tekan("del");
  };
  useEffect(() => {
    if (langkah === "bayar") panel.current?.focus({ preventScroll: true });
  }, [langkah]);

  const pesan =
    gagal ??
    (salah && n
      ? salah
      : tetap
        ? t("Nominal sudah ditentukan toko.", "The shop set the amount.")
        : t("Ketik nominal yang mau dibayar.", "Type the amount to pay."));
  const pesanSalah = Boolean(gagal) || Boolean(salah && n);

  return keBody(
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape and typed digits
    <div
      className={dapat ? "qs dapat" : "qs"}
      role="dialog"
      aria-modal="true"
      aria-label={t("Scan QRIS", "Scan QRIS")}
      onKeyDown={onKey}
    >
      <video ref={video} playsInline muted tabIndex={-1} />
      <div className="qs-lubang" aria-hidden="true">
        <i className="a" />
        <i className="b" />
        <i className="c" />
        <i className="d" />
        {langkah === "scan" && !kameraMati ? (
          <span className="qs-garis" />
        ) : null}
      </div>

      <div className="qs-atas">
        <button
          type="button"
          className="wl-kaca bulat"
          onClick={onBatal}
          aria-label={t("Tutup", "Close")}
        >
          <Ikon nama="tutup" />
        </button>
        <b>{t("Scan QRIS", "Scan QRIS")}</b>
        {senter !== null ? (
          <button
            type="button"
            className={senter ? "wl-kaca bulat on" : "wl-kaca bulat"}
            onClick={nyalakanSenter}
            aria-pressed={senter}
            aria-label={t("Senter", "Flashlight")}
          >
            <Ikon nama="matahari" />
          </button>
        ) : (
          <span style={{ width: 42 }} />
        )}
      </div>

      <div className="qs-bawah">
        {simulasi ? (
          <span className="chip c-kaca qs-chip">
            {t(
              "Simulasi untuk demo: tidak ada uang yang dikirim ke toko",
              "Demo simulation: no money is sent to the shop",
            )}
          </span>
        ) : null}
        <p
          className="qs-pesan"
          role={salahScan || kameraMati ? "alert" : undefined}
        >
          {salahScan ??
            (kameraMati
              ? t(
                  "Kamera tidak bisa dibuka. Pilih foto QR dari galeri atau tempel kodenya.",
                  "The camera couldn't open. Pick a QR photo from your gallery or paste the code.",
                )
              : t(
                  "Arahkan kamera ke kode QRIS toko",
                  "Point your camera at the shop's QRIS code",
                ))}
        </p>
        {tempel ? (
          <form
            className="qs-tempel"
            onSubmit={(e) => {
              e.preventDefault();
              pakai(teks);
            }}
          >
            <input
              className="inp"
              autoComplete="off"
              // biome-ignore lint/a11y/noAutofocus: opened on purpose to paste
              autoFocus
              value={teks}
              placeholder="000201…"
              aria-label={t("Isi kode QRIS", "QRIS code text")}
              onChange={(e) => setTeks(e.target.value)}
            />
            <button type="submit" className="wl-kaca" disabled={!teks.trim()}>
              {t("Baca", "Read")}
            </button>
          </form>
        ) : null}
        <div className="qs-tombol">
          <label className="wl-kaca">
            <Ikon nama="unduh" />
            {t("Galeri", "Gallery")}
            <input
              type="file"
              accept="image/*"
              className="visually-hidden"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                try {
                  const bitmap = await createImageBitmap(file);
                  pakai(bacaGambar(bitmap, bitmap.width, bitmap.height));
                } catch {
                  pakai(null);
                }
              }}
            />
          </label>
          <button type="button" className="wl-kaca" onClick={bacaTempel}>
            <Ikon nama="salin" />
            {t("Tempel kode", "Paste code")}
          </button>
        </div>
      </div>

      {langkah !== "scan" && toko ? (
        <div className="sh-lapis" style={{ zIndex: 2 }}>
          <div
            className="sh-tirai"
            onClick={langkah === "bayar" ? scanLagi : undefined}
            aria-hidden="true"
          />
          <div className="sh-panel" tabIndex={-1} ref={panel}>
            <div className="sh-grip" aria-hidden="true" />
            <div className="sh-kepala">
              <button
                type="button"
                className="sh-bk"
                onClick={scanLagi}
                disabled={langkah === "proses"}
                aria-label={t("Scan ulang", "Scan again")}
              >
                <Ikon nama="kembali" />
              </button>
              <h2>{t("Bayar", "Pay")}</h2>
              <span style={{ width: 40 }} />
            </div>
            <span className="sh-aman">
              <Ikon nama="gembok" />
              {simulasi
                ? t(
                    "Simulasi: toko tidak menerima uang",
                    "Simulation: the shop receives no money",
                  )
                : t(
                    "Dibayar lewat jaringan QRIS",
                    "Paid over the QRIS network",
                  )}
            </span>

            {langkah === "bayar" ? (
              <>
                <div className="sh-dari ungu">
                  <span className="ava qs-ava">
                    {toko.merchantName.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="t">
                    <small>{t("Bayar ke", "Pay to")}</small>
                    <b>{toko.merchantName}</b>
                    <span>
                      {[
                        toko.merchantCity,
                        tetap
                          ? t("QRIS dinamis", "Dynamic QRIS")
                          : t("QRIS statis", "Static QRIS"),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <span className="kn">
                    <Ikon nama="qris" />
                  </span>
                </div>
                <div
                  className={goyang ? "sh-angka goyang" : "sh-angka"}
                  aria-live="polite"
                >
                  <span>{formatRupiah(n)}</span>
                  {tetap ? null : <i className="sh-caret" aria-hidden="true" />}
                </div>
                <p className={pesanSalah ? "sh-pesan salah" : "sh-pesan"}>
                  {pesan}
                </p>
                <div className="sh-rinci">
                  <div>
                    <span>{t("Dari", "From")}</span>
                    <span>
                      {t("Saldo Lokartha", "Lokartha balance")} ·{" "}
                      {formatRupiah(saldo)}
                    </span>
                  </div>
                  <div>
                    <span>{t("Biaya", "Fee")}</span>
                    <span>Rp0</span>
                  </div>
                  <div>
                    <span>{t("Total", "Total")}</span>
                    <span>{formatRupiah(n)}</span>
                  </div>
                </div>
                {tetap ? null : (
                  <div className="sh-pad">
                    {[
                      "1",
                      "2",
                      "3",
                      "4",
                      "5",
                      "6",
                      "7",
                      "8",
                      "9",
                      "000",
                      "0",
                      "del",
                    ].map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => tekan(k)}
                        aria-label={k === "del" ? t("Hapus", "Delete") : k}
                      >
                        {k === "del" ? <Ikon nama="kembali" /> : k}
                      </button>
                    ))}
                  </div>
                )}
                <div className="sh-bawah">
                  <button
                    type="button"
                    className={`sh-tahan${tahan ? " on" : ""}${salah ? " mati" : ""}`}
                    onPointerDown={mulaiTahan}
                    onPointerUp={lepas}
                    onPointerLeave={lepas}
                    onPointerCancel={lepas}
                    onContextMenu={(e) => e.preventDefault()}
                    onClick={(e) => {
                      if (e.detail > 0 && Date.now() - turun.current < 3000)
                        return;
                      void konfirmasi();
                    }}
                  >
                    <span className="sh-isi" aria-hidden="true" />
                    <span className="sh-lbl">
                      {tahan
                        ? t("Tahan terus… bayar ", "Keep holding… pay ")
                        : t("Tahan untuk bayar ", "Hold to pay ")}
                      {formatRupiah(n)}
                    </span>
                  </button>
                  <p className="sh-hint">
                    {t(
                      "Tekan dan tahan untuk konfirmasi. Pakai keyboard? Tekan Enter.",
                      "Press and hold to confirm. Using a keyboard? Press Enter.",
                    )}
                  </p>
                </div>
              </>
            ) : (
              <div className="sh-proses" role="status">
                <span className="sh-cincin" aria-hidden="true" />
                <b style={{ fontSize: 18 }}>
                  {t(
                    `Membayar ${toko.merchantName}`,
                    `Paying ${toko.merchantName}`,
                  )}
                </b>
                <div className="sh-langkah">
                  <div>
                    <span>
                      <Ikon nama="centang" />
                    </span>
                    {t("Kode QRIS diperiksa", "QRIS code checked")}
                  </div>
                  <div>
                    <span>
                      <Ikon nama="centang" />
                    </span>
                    {t("Pembayaran diproses", "Payment processed")}
                  </div>
                  <div>
                    <span>
                      <Ikon nama="centang" />
                    </span>
                    {simulasi
                      ? t("Dicatat (simulasi)", "Recorded (simulation)")
                      : t("Dikirim ke toko", "Sent to the shop")}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>,
  );
}
