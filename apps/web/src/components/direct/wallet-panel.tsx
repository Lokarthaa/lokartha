"use client";

import { PAYOUT_DESTINATIONS, type PayoutDestination } from "@lokartha/shared";
import { useEffect, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { type BarisBukti, TransaksiBerhasil } from "@/components/d/berhasil";
import { Ikon } from "@/components/d/ikon";
import { formatDay, formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { TOPUP, transferTitle, type WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";
import { digitsOf } from "../ui/rupiah-input";
import { SendForm } from "./send-form";

const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });

/** The quick amounts under the field, as the design shows them. */
const CEPAT = [
  { nilai: 100_000, kata: "Rp100rb" },
  { nilai: 500_000, kata: "Rp500rb" },
  { nilai: 1_000_000, kata: "Rp1jt" },
];

/** The top-up we sent the visitor to pay, checked when they come back. */
const ISI_TERAKHIR = "lokartha-isi-terakhir";

/** Saldo: top up on a payment page, or send it out (design Pendana-Saldo). */
export function WalletPanel({
  wallet,
  busy,
  run,
  demoTools = false,
  kepala = true,
  tarikLabel,
}: {
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: the payment page can simulate the payment. */
  demoTools?: boolean;
  /** Show the saldo on top; the Saldo page has it in the sky instead. */
  kepala?: boolean;
  tarikLabel?: string;
}) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const call = useApi();
  const [mode, setMode] = useState<"isi" | "tarik">("isi");
  const [amount, setAmount] = useState(String(500_000));
  const topup = Number(digitsOf(amount)) || 0;
  const balance = wallet?.balance ?? 0;
  const unpaid = wallet?.transfers.find(
    (row) => row.status === "pending" && row.paymentUrl,
  );
  const salah = topup < TOPUP.min || topup > TOPUP.max;
  const [bukti, setBukti] = useState<{
    jenis: "isi" | "tarik";
    jumlah: number;
    selesai: boolean;
    nomor: string;
    rincian: BarisBukti[];
  } | null>(null);
  // Back from the payment page: once the top-up we sent them to has gone
  // through, show it as done.
  useEffect(() => {
    const id = window.sessionStorage.getItem(ISI_TERAKHIR);
    if (!id || !wallet) return;
    const row = wallet.transfers.find((r) => r.id === id);
    if (!row || row.status === "pending") return;
    window.sessionStorage.removeItem(ISI_TERAKHIR);
    if (row.status !== "succeeded") return;
    setBukti({
      jenis: "isi",
      jumlah: row.amount,
      selesai: true,
      nomor: row.id,
      rincian: [],
    });
  }, [wallet]);

  return (
    <section className="dompet" aria-labelledby="saldo">
      {bukti ? (
        <TransaksiBerhasil
          judul={
            bukti.jenis === "isi"
              ? t("Saldo berhasil diisi", "Top-up successful")
              : bukti.selesai
                ? t("Penarikan berhasil", "Withdrawal successful")
                : t("Penarikan sedang diproses", "Withdrawal on its way")
          }
          jumlah={bukti.jumlah}
          pesan={
            bukti.jenis === "isi"
              ? t(
                  "Uangnya sudah masuk ke saldo Lokartha kamu.",
                  "The money is in your Lokartha balance.",
                )
              : bukti.selesai
                ? t(
                    "Uangnya sudah dikirim ke rekeningmu.",
                    "The money has been sent to your account.",
                  )
                : t(
                    "Uangnya sudah keluar dari saldo dan sedang dikirim bank. Biasanya masuk dalam beberapa menit.",
                    "It has left your balance and the bank is sending it. It usually lands within minutes.",
                  )
          }
          rincian={[
            [
              t("Jenis", "Type"),
              bukti.jenis === "isi"
                ? t("Isi saldo", "Top-up")
                : t("Tarik ke rekening", "Withdraw to bank"),
            ],
            ...bukti.rincian,
          ]}
          nomor={bukti.nomor}
          tombol={t("Selesai", "Done")}
          onTutup={() => setBukti(null)}
        />
      ) : null}
      {kepala ? (
        <div className="kartu p dompet-kepala">
          <h2 id="saldo" className="kk b redup">
            {t("Saldo kamu", "Your balance")}
          </h2>
          <p className="n">{formatRupiah(balance)}</p>
        </div>
      ) : (
        <h2 id="saldo" className="visually-hidden">
          {t("Isi atau tarik saldo", "Top up or withdraw")}
        </h2>
      )}

      <div className="pil">
        <button
          type="button"
          className={mode === "isi" ? "on" : undefined}
          aria-pressed={mode === "isi"}
          onClick={() => setMode("isi")}
        >
          {t("Isi saldo", "Top up")}
        </button>
        <button
          type="button"
          className={mode === "tarik" ? "on" : undefined}
          aria-pressed={mode === "tarik"}
          onClick={() => setMode("tarik")}
        >
          {tarikLabel ?? t("Tarik ke bank", "Withdraw to bank")}
        </button>
      </div>

      {unpaid ? (
        <div className="info">
          <Ikon nama="info" />
          <p>
            {t(
              <>
                Pembayaran {formatRupiah(unpaid.amount)} belum diselesaikan.{" "}
                <a href={unpaid.paymentUrl as string}>Lanjutkan bayar</a>. Kalau
                sudah bayar, saldo masuk sendiri.
              </>,
              <>
                The {formatRupiah(unpaid.amount)} payment isn't finished.{" "}
                <a href={unpaid.paymentUrl as string}>Continue paying</a>. Once
                you've paid, your balance updates by itself.
              </>,
            )}
          </p>
        </div>
      ) : null}

      {mode === "isi" ? (
        wallet?.topupAvailable ? (
          <div className="dompet-isi">
            <div className="kartu p">
              <label className="lbl" htmlFor="isi-saldo">
                {t("Nominal", "Amount")}
              </label>
              <input
                id="isi-saldo"
                className="inp"
                inputMode="numeric"
                autoComplete="off"
                value={topup ? titik.format(topup) : ""}
                aria-invalid={salah}
                aria-describedby="isi-saldo-bantu"
                onChange={(event) => setAmount(digitsOf(event.target.value))}
              />
              <div className="dompet-cepat">
                {CEPAT.map((pilihan) => (
                  <button
                    key={pilihan.nilai}
                    type="button"
                    className={topup === pilihan.nilai ? "chip c-n" : "chip"}
                    aria-pressed={topup === pilihan.nilai}
                    onClick={() => setAmount(String(pilihan.nilai))}
                  >
                    {pilihan.kata}
                  </button>
                ))}
              </div>
              <p className="bantu" id="isi-saldo-bantu">
                {t(
                  <>
                    {formatRupiah(TOPUP.min)} sampai {formatRupiah(TOPUP.max)}.
                    Di halaman berikutnya kamu pilih sendiri cara bayarnya.
                  </>,
                  <>
                    {formatRupiah(TOPUP.min)} to {formatRupiah(TOPUP.max)}. On
                    the next page you choose how to pay.
                  </>,
                )}
              </p>
              {demoTools ? (
                <p className="bantu">
                  {t(
                    "Mode tes: di halaman bayar ada tombol untuk pura-pura membayar.",
                    "Test mode: the payment page has a button to pretend to pay.",
                  )}
                </p>
              ) : null}
            </div>
            <button
              type="button"
              className="button primary btn btn-lebar"
              disabled={busy !== null || salah}
              onClick={() =>
                run("topup", async () => {
                  const { origin, pathname } = window.location;
                  const created = await call<{
                    id: string;
                    paymentUrl: string;
                  }>("/wallet/topups", {
                    body: {
                      amount: topup,
                      returnUrl: `${origin}${pathname}`,
                    },
                  });
                  window.sessionStorage.setItem(ISI_TERAKHIR, created.id);
                  window.location.assign(created.paymentUrl);
                })
              }
            >
              {busy === "topup"
                ? t("Membuka…", "Opening…")
                : t(
                    `Isi ${formatRupiah(topup)}`,
                    `Top up ${formatRupiah(topup)}`,
                  )}
            </button>
          </div>
        ) : (
          <p className="info">
            {t("Isi saldo belum tersedia.", "Top-ups aren't available yet.")}
          </p>
        )
      ) : (
        <div className="kartu p">
          <SendForm
            balance={balance}
            busy={busy}
            onCancel={() => setMode("isi")}
            onSend={(transfer) =>
              run("withdraw", async () => {
                const sent = await call<{ id: string; status: string }>(
                  "/wallet/withdrawals",
                  { body: transfer },
                );
                setMode("isi");
                const tujuan =
                  PAYOUT_DESTINATIONS[transfer.bank as PayoutDestination]
                    ?.name ?? transfer.bank;
                setBukti({
                  jenis: "tarik",
                  jumlah: transfer.amount,
                  selesai: sent.status === "succeeded",
                  nomor: sent.id,
                  rincian: [
                    [
                      t("Ke", "To"),
                      `${tujuan} ·· ${transfer.accountNumber.slice(-4)}`,
                    ],
                    [t("Penerima", "Recipient"), transfer.accountHolder],
                  ],
                });
              })
            }
          />
        </div>
      )}

      {wallet && wallet.transfers.length > 0 ? (
        <div className="riwayat-transfer">
          <div className="bag">
            <h2>{t("Riwayat", "History")}</h2>
          </div>
          <div className="kartu p akun-daftar">
            {wallet.transfers.slice(0, 8).map((row) => {
              const masuk = row.kind === "topup";
              return (
                <div key={row.id} className="li">
                  <span className={masuk ? "ico l" : "ico"} aria-hidden="true">
                    <Ikon nama={masuk ? "unduh" : "kirim"} />
                  </span>
                  <span className="t">
                    <b>{transferTitle(row, bhs)}</b>
                    <span>
                      {row.status === "succeeded"
                        ? ""
                        : row.status === "failed"
                          ? t("Gagal · ", "Failed · ")
                          : t("Menunggu · ", "Pending · ")}
                      {formatDay(row.createdAt, bhs)}
                    </span>
                  </span>
                  <span
                    className="b"
                    style={
                      masuk && row.status === "succeeded"
                        ? { color: "var(--rumput-tua)" }
                        : undefined
                    }
                  >
                    {masuk ? "+" : "−"}
                    {formatRupiah(row.amount)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
