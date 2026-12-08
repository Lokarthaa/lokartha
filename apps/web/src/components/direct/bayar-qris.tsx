"use client";

import { type QrisInfo, readQris } from "@lokartha/shared";
import jsQR from "jsqr";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { formatRupiah } from "@/lib/loan";
import { digitsOf } from "../ui/rupiah-input";

const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });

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

/**
 * Demo: pay any merchant's QRIS from the saldo. A simulation, and it says so:
 * no money reaches the merchant.
 */
export function BayarQris({
  saldo,
  busy,
  onBayar,
  onBatal,
}: {
  saldo: number;
  busy: string | null;
  onBayar: (input: { payload: string; amount: number; toko: QrisInfo }) => void;
  onBatal: () => void;
}) {
  const t = useT();
  const [payload, setPayload] = useState<string | null>(null);
  const [teks, setTeks] = useState("");
  const [salah, setSalah] = useState<string | null>(null);
  const [kamera, setKamera] = useState(false);
  const [amount, setAmount] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const toko = payload ? readQris(payload) : null;

  const pakai = (isi: string | null) => {
    if (!isi) {
      setSalah(
        t("Kode QR belum terbaca. Coba lagi.", "No QR code found. Try again."),
      );
      return;
    }
    const info = readQris(isi);
    if (!info) {
      setSalah(
        t(
          "Kode ini bukan QRIS yang bisa dibaca.",
          "This isn't a QRIS code we can read.",
        ),
      );
      return;
    }
    setSalah(null);
    setPayload(isi.trim());
    setAmount(info.amount ? String(info.amount) : "");
    setKamera(false);
  };

  // The camera loop reads the latest handlers without restarting.
  const terbaru = useRef({ pakai, gagal: () => {} });
  terbaru.current = {
    pakai,
    gagal: () => {
      setKamera(false);
      setSalah(
        t(
          "Kamera tidak bisa dibuka. Unggah foto kodenya atau tempel isinya.",
          "The camera couldn't open. Upload a photo of the code or paste it.",
        ),
      );
    },
  };

  // Camera: read a frame a few times a second until a code turns up.
  useEffect(() => {
    if (!kamera) return;
    let stream: MediaStream | null = null;
    let timer = 0;
    let selesai = false;
    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then((s) => {
        stream = s;
        if (selesai || !video.current) return;
        video.current.srcObject = s;
        void video.current.play();
        timer = window.setInterval(() => {
          const el = video.current;
          if (!el || el.readyState < 2) return;
          const isi = bacaGambar(el, el.videoWidth, el.videoHeight);
          if (isi && readQris(isi)) terbaru.current.pakai(isi);
        }, 300);
      })
      .catch(() => terbaru.current.gagal());
    return () => {
      selesai = true;
      window.clearInterval(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
  }, [kamera]);

  const nominal = Number(digitsOf(amount)) || 0;
  const kurang = nominal > saldo;

  return (
    <div className="kartu p bayar-qris">
      <p className="catatan-risiko">
        <Ikon nama="awas" />
        <span>
          {t(
            "Simulasi untuk demo: tidak ada uang yang dikirim ke toko. Saldomu hanya berkurang di prototipe ini.",
            "Demo simulation: no money is sent to the shop. Your balance only goes down in this prototype.",
          )}
        </span>
      </p>

      {!toko ? (
        <>
          {kamera ? (
            <div className="bayar-qris-kamera">
              <video ref={video} playsInline muted />
              <span className="bayar-qris-bingkai" aria-hidden="true" />
            </div>
          ) : null}
          <div className="bayar-qris-pilih">
            <button
              type="button"
              className="button primary btn"
              onClick={() => {
                setSalah(null);
                setKamera((v) => !v);
              }}
            >
              <Ikon nama="qris" />
              {kamera
                ? t("Tutup kamera", "Close camera")
                : t("Scan QRIS", "Scan QRIS")}
            </button>
            <label className="button btn btn-garis">
              <Ikon nama="unduh" />
              {t("Unggah foto QR", "Upload QR photo")}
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
          </div>
          <div>
            <label className="lbl" htmlFor="qris-teks">
              {t("Atau tempel isi kodenya", "Or paste the code's text")}
            </label>
            <div className="bayar-qris-tempel">
              <input
                id="qris-teks"
                className="inp"
                autoComplete="off"
                value={teks}
                placeholder="000201…"
                onChange={(event) => setTeks(event.target.value)}
              />
              <button
                type="button"
                className="button btn btn-garis"
                disabled={!teks.trim()}
                onClick={() => pakai(teks)}
              >
                {t("Baca", "Read")}
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="bayar-qris-toko">
            <span className="ico n" aria-hidden="true">
              <Ikon nama="qris" />
            </span>
            <span>
              <b>{toko.merchantName}</b>
              {toko.merchantCity ? (
                <span className="k redup"> · {toko.merchantCity}</span>
              ) : null}
            </span>
          </div>
          <div>
            <label className="lbl" htmlFor="qris-nominal">
              {t("Nominal", "Amount")}
            </label>
            <input
              id="qris-nominal"
              className="inp"
              inputMode="numeric"
              autoComplete="off"
              readOnly={toko.amount !== null}
              value={nominal ? titik.format(nominal) : ""}
              aria-invalid={kurang}
              onChange={(event) => setAmount(digitsOf(event.target.value))}
            />
            <p className="bantu">
              {toko.amount !== null
                ? t(
                    "Nominal sudah ditentukan oleh toko.",
                    "The shop set the amount.",
                  )
                : t(
                    `Saldo tersedia ${formatRupiah(saldo)}.`,
                    `Available balance ${formatRupiah(saldo)}.`,
                  )}
            </p>
            {kurang ? (
              <p className="notice error" role="alert">
                {t("Saldo tidak cukup.", "Your balance isn't enough.")}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            className="button primary btn"
            disabled={busy !== null || nominal <= 0 || kurang}
            onClick={() =>
              payload && onBayar({ payload, amount: nominal, toko })
            }
          >
            {busy === "bayar-qris"
              ? t("Membayar…", "Paying…")
              : t(
                  `Bayar ${formatRupiah(nominal)} (simulasi)`,
                  `Pay ${formatRupiah(nominal)} (simulation)`,
                )}
          </button>
          <button
            type="button"
            className="link"
            onClick={() => {
              setPayload(null);
              setTeks("");
            }}
          >
            {t("Scan kode lain", "Scan another code")}
          </button>
        </>
      )}

      {salah ? (
        <p className="notice error" role="alert">
          {salah}
        </p>
      ) : null}
      <button type="button" className="link" onClick={onBatal}>
        {t("Batal", "Cancel")}
      </button>
    </div>
  );
}
