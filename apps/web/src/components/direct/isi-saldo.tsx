"use client";

import type { VirtualAccountBank } from "@lokartha/shared";
import Image from "next/image";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { TOPUP, type WalletTransfer, type WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";
import { digitsOf } from "../ui/rupiah-input";

/** The top-up we sent the visitor to pay, checked when they come back. */
export const ISI_TERAKHIR = "lokartha-isi-terakhir";

const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });

/** The quick amounts under the field, as the design shows them. */
const CEPAT = [
  { nilai: 100_000, kata: "Rp100rb" },
  { nilai: 500_000, kata: "Rp500rb" },
  { nilai: 1_000_000, kata: "Rp1jt" },
];

const BANK_VA: Array<{ kode: VirtualAccountBank; nama: string }> = [
  { kode: "BCA", nama: "BCA" },
  { kode: "BNI", nama: "BNI" },
  { kode: "BRI", nama: "BRI" },
  { kode: "MANDIRI", nama: "Mandiri" },
];

/** A top-up waiting to be paid: a code to scan or an account to send to. */
export interface Tagihan {
  id: string;
  amount: number;
  qrString: string | null;
  bank: string | null;
  accountNumber: string | null;
}

/** The newest unpaid top-up the app can show again: a code or an account. */
export function tagihanTerbuka(
  transfers: WalletTransfer[] | undefined,
): Tagihan | null {
  const row = transfers?.find(
    (r) =>
      r.kind === "topup" &&
      r.status === "pending" &&
      !r.forLoan &&
      (r.qrString !== null || Boolean(r.accountNumber)),
  );
  if (!row) return null;
  return {
    id: row.id,
    amount: row.amount,
    qrString: row.qrString,
    bank: row.bank,
    accountNumber: row.accountNumber ?? null,
  };
}

/**
 * Isi saldo without leaving the app: a QRIS code any bank or e-wallet app can
 * scan, or a bank account number to transfer to. The saldo grows on its own
 * once the money arrives.
 */
export function IsiSaldo({
  wallet,
  busy,
  run,
  demoTools,
  onLunas,
}: {
  wallet: WalletView;
  busy: string | null;
  run: Run;
  demoTools: boolean;
  /** The open top-up was paid. */
  onLunas: (row: WalletTransfer) => void;
}) {
  const t = useT();
  const call = useApi();
  const [amount, setAmount] = useState(String(500_000));
  const [baru, setBaru] = useState<Tagihan | null>(null);
  const [tutup, setTutup] = useState<string | null>(null);
  const nominal = Number(digitsOf(amount)) || 0;
  const salah = nominal < TOPUP.min || nominal > TOPUP.max;

  const terbuka = baru ?? tagihanTerbuka(wallet.transfers);
  const tagihan = terbuka && terbuka.id !== tutup ? terbuka : null;

  // The open top-up was settled: tell the page, then go back to the form.
  useEffect(() => {
    if (!tagihan) return;
    const row = wallet.transfers.find((r) => r.id === tagihan.id);
    if (!row || row.status === "pending") return;
    setBaru(null);
    setTutup(tagihan.id);
    if (row.status === "succeeded") onLunas(row);
  }, [wallet, tagihan, onLunas]);

  if (tagihan) {
    return (
      <TagihanKartu
        tagihan={tagihan}
        busy={busy}
        demoTools={demoTools}
        onSimulasi={() =>
          run("isi-simulasi", async () => {
            await call(`/wallet/topups/${tagihan.id}/simulate`, { body: {} });
            // The test payment reports back a moment later.
            await new Promise((resolve) => setTimeout(resolve, 2_500));
          })
        }
        onGanti={() => {
          setBaru(null);
          setTutup(tagihan.id);
        }}
      />
    );
  }

  return (
    <div className="kartu p isi-saldo">
      <div>
        <label className="lbl" htmlFor="isi-saldo">
          {t("Nominal", "Amount")}
        </label>
        <input
          id="isi-saldo"
          className="inp"
          inputMode="numeric"
          autoComplete="off"
          value={nominal ? titik.format(nominal) : ""}
          aria-invalid={nominal > 0 && salah}
          aria-describedby="isi-saldo-bantu"
          onChange={(event) => setAmount(digitsOf(event.target.value))}
        />
        <div className="dompet-cepat">
          {CEPAT.map((pilihan) => (
            <button
              key={pilihan.nilai}
              type="button"
              className={nominal === pilihan.nilai ? "chip c-n" : "chip"}
              aria-pressed={nominal === pilihan.nilai}
              onClick={() => setAmount(String(pilihan.nilai))}
            >
              {pilihan.kata}
            </button>
          ))}
        </div>
        <p className="bantu" id="isi-saldo-bantu">
          {t(
            `${formatRupiah(TOPUP.min)} sampai ${formatRupiah(TOPUP.max)}.`,
            `${formatRupiah(TOPUP.min)} to ${formatRupiah(TOPUP.max)}.`,
          )}
        </p>
      </div>

      <p className="bantu">
        {t(
          "Setelah ini kamu diarahkan ke halaman pembayaran untuk memilih cara bayar: QRIS, transfer bank, dompet digital, atau gerai. Saldo bertambah sendiri begitu pembayaran masuk.",
          "Next you're taken to the payment page to choose how to pay: QRIS, bank transfer, e-wallet, or a store. Your balance grows on its own once the payment arrives.",
        )}
      </p>

      <button
        type="button"
        className="button primary btn isi-kirim"
        disabled={busy !== null || salah}
        onClick={() =>
          run("topup", async () => {
            const { origin, pathname } = window.location;
            const created = await call<{ id: string; paymentUrl: string }>(
              "/wallet/topups",
              {
                body: {
                  amount: nominal,
                  method: "page",
                  returnUrl: `${origin}${pathname}`,
                },
              },
            );
            // Paid on the gateway's page; coming back shows the result.
            window.sessionStorage.setItem(ISI_TERAKHIR, created.id);
            window.location.assign(created.paymentUrl);
          })
        }
      >
        {busy === "topup"
          ? t("Membuka halaman pembayaran…", "Opening the payment page…")
          : t(
              `Lanjut bayar ${formatRupiah(nominal)}`,
              `Continue to pay ${formatRupiah(nominal)}`,
            )}
      </button>
    </div>
  );
}

/** The code to scan, or the account to send to, while the money is on its way. */
function TagihanKartu({
  tagihan,
  busy,
  demoTools,
  onSimulasi,
  onGanti,
}: {
  tagihan: Tagihan;
  busy: string | null;
  demoTools: boolean;
  onSimulasi: () => void;
  onGanti: () => void;
}) {
  const t = useT();
  const [gambar, setGambar] = useState<string | null>(null);
  const [tersalin, setTersalin] = useState(false);
  useEffect(() => {
    if (!tagihan.qrString) return;
    let hidup = true;
    QRCode.toDataURL(tagihan.qrString, { margin: 1, width: 480 })
      .then((url) => {
        if (hidup) setGambar(url);
      })
      .catch(() => {});
    return () => {
      hidup = false;
    };
  }, [tagihan.qrString]);

  const qris = tagihan.qrString !== null;
  const namaBank =
    BANK_VA.find((b) => b.kode === tagihan.bank)?.nama ?? tagihan.bank ?? "";

  return (
    <div className="kartu p tagihan" aria-live="polite">
      <div className="tagihan-kepala">
        <span className="chip c-d tagihan-status">
          <span className="denyut" aria-hidden="true" />
          {t("Menunggu pembayaran", "Waiting for payment")}
        </span>
        <p className="tagihan-jumlah">{formatRupiah(tagihan.amount)}</p>
      </div>

      {qris ? (
        <>
          <div className="tagihan-qr">
            {gambar ? (
              <Image
                src={gambar}
                alt={t("Kode QRIS untuk isi saldo", "QRIS code to top up")}
                width={240}
                height={240}
                unoptimized
              />
            ) : (
              <span className="tagihan-qr-kosong" aria-hidden="true" />
            )}
          </div>
          <ol className="tagihan-langkah">
            <li>
              {t(
                "Buka aplikasi bank atau dompet digital apa saja.",
                "Open any banking or e-money app.",
              )}
            </li>
            <li>
              {t(
                "Pilih bayar pakai QRIS, lalu scan kode ini.",
                "Choose pay by QRIS and scan this code.",
              )}
            </li>
            <li>
              {t(
                "Saldo bertambah sendiri begitu terbayar.",
                "Your balance grows on its own once it's paid.",
              )}
            </li>
          </ol>
        </>
      ) : (
        <div className="tagihan-va">
          <p className="k redup">
            {t(`Transfer ke rekening ${namaBank}`, `Transfer to ${namaBank}`)}
          </p>
          <div className="tagihan-nomor">
            <b>{tagihan.accountNumber}</b>
            <button
              type="button"
              className="chip"
              onClick={() => {
                navigator.clipboard
                  ?.writeText(tagihan.accountNumber ?? "")
                  .then(() => setTersalin(true))
                  .catch(() => {});
              }}
            >
              <Ikon nama={tersalin ? "centang" : "salin"} />{" "}
              {tersalin ? t("Tersalin", "Copied") : t("Salin", "Copy")}
            </button>
          </div>
          <p className="bantu">
            {t(
              `Kirim tepat ${formatRupiah(tagihan.amount)} dari aplikasi bank mana saja. Saldo bertambah sendiri begitu uangnya masuk.`,
              `Send exactly ${formatRupiah(tagihan.amount)} from any banking app. Your balance grows on its own once it arrives.`,
            )}
          </p>
        </div>
      )}

      <div className="tagihan-aksi">
        {demoTools ? (
          <button
            type="button"
            className="btn btn-garis btn-k"
            disabled={busy !== null}
            onClick={onSimulasi}
          >
            {busy === "isi-simulasi"
              ? t("Memproses…", "Processing…")
              : t("Mode tes: tandai terbayar", "Test mode: mark as paid")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-krem btn-k"
          disabled={busy !== null}
          onClick={onGanti}
        >
          {t("Ganti nominal atau cara bayar", "Change amount or method")}
        </button>
      </div>
    </div>
  );
}
