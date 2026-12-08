"use client";

import { PAYOUT_DESTINATIONS, type PayoutDestination } from "@lokartha/shared";
import { useCallback, useEffect, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { type BarisBukti, TransaksiBerhasil } from "@/components/d/berhasil";
import { Ikon } from "@/components/d/ikon";
import { formatDay, formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import {
  transferTitle,
  type WalletTransfer,
  type WalletView,
} from "@/lib/wallet";
import type { Run } from "../borrower/run";
import { BayarQris } from "./bayar-qris";
import { ISI_TERAKHIR, IsiSaldo, tagihanTerbuka } from "./isi-saldo";
import { arusBulanIni } from "./saldo-ringkas";
import { SendForm } from "./send-form";

/** Saldo: top up on a payment page, or send it out (design Pendana-Saldo). */
export function WalletPanel({
  wallet,
  busy,
  run,
  demoTools = false,
  awal = null,
  tarikLabel,
}: {
  /** The panel open at first: none, so the wallet card leads. */
  awal?: "isi" | "tarik" | null;
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: the payment page can simulate the payment. */
  demoTools?: boolean;
  tarikLabel?: string;
}) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const call = useApi();
  const [mode, setMode] = useState<"isi" | "tarik" | "bayar" | null>(
    // A code or account still waiting to be paid stays in view.
    () => awal ?? (wallet && tagihanTerbuka(wallet.transfers) ? "isi" : null),
  );
  const [tampil, setTampil] = useState(true);
  const balance = wallet?.balance ?? 0;
  const bulan = wallet ? arusBulanIni(wallet) : { masuk: 0, keluar: 0 };
  const menunggu = (wallet?.transfers ?? [])
    .filter((row) => row.status === "pending")
    .reduce((sum, row) => sum + row.amount, 0);
  const unpaid = wallet?.transfers.find(
    (row) => row.status === "pending" && row.paymentUrl,
  );
  const [bukti, setBukti] = useState<{
    jenis: "isi" | "tarik" | "bayar";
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

  const onLunas = useCallback(
    (row: WalletTransfer) =>
      setBukti({
        jenis: "isi",
        jumlah: row.amount,
        selesai: true,
        nomor: row.id,
        rincian: [],
      }),
    [],
  );

  return (
    <section className="dompet" aria-labelledby="saldo">
      {bukti ? (
        <TransaksiBerhasil
          judul={
            bukti.jenis === "bayar"
              ? t(
                  "Pembayaran QRIS berhasil (simulasi)",
                  "QRIS payment done (simulation)",
                )
              : bukti.jenis === "isi"
                ? t("Saldo berhasil diisi", "Top-up successful")
                : bukti.selesai
                  ? t("Penarikan berhasil", "Withdrawal successful")
                  : t("Penarikan sedang diproses", "Withdrawal on its way")
          }
          jumlah={bukti.jumlah}
          pesan={
            bukti.jenis === "bayar"
              ? t(
                  "Ini simulasi: saldomu berkurang, tapi tidak ada uang yang dikirim ke toko.",
                  "This is a simulation: your balance went down, but no money was sent to the shop.",
                )
              : bukti.jenis === "isi"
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
              bukti.jenis === "bayar"
                ? t("Bayar QRIS (simulasi)", "QRIS payment (simulation)")
                : bukti.jenis === "isi"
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
      <div className="inv plum kartu-dompet">
        <span className="kartu-dompet-selip" aria-hidden="true" />
        <div className="kartu-dompet-isi">
          <h2 id="saldo" className="k kartu-dompet-label">
            {t("Saldo Lokartha", "Lokartha balance")}
          </h2>
          <div className="kartu-dompet-angka">
            <p className="n">{tampil ? formatRupiah(balance) : "Rp ••••••"}</p>
            <button
              type="button"
              className="kartu-dompet-mata"
              aria-pressed={!tampil}
              aria-label={
                tampil
                  ? t("Sembunyikan saldo", "Hide balance")
                  : t("Tampilkan saldo", "Show balance")
              }
              onClick={() => setTampil((v) => !v)}
            >
              <Ikon nama="mata" />
            </button>
          </div>
          <p className="kk kartu-dompet-bulan">
            {t("Bulan ini", "This month")}{" "}
            <b>+{tampil ? formatRupiah(bulan.masuk) : "••••"}</b>{" "}
            <b>−{tampil ? formatRupiah(bulan.keluar) : "••••"}</b>
            {menunggu > 0 ? (
              <>
                {" · "}
                {t("menunggu", "pending")}{" "}
                {tampil ? formatRupiah(menunggu) : "••••"}
              </>
            ) : null}
          </p>
          <div
            className={
              demoTools ? "kartu-dompet-tombol tiga" : "kartu-dompet-tombol"
            }
          >
            <button
              type="button"
              className={mode === "isi" ? "btn btn-krem on" : "btn btn-kaca"}
              aria-pressed={mode === "isi"}
              onClick={() => setMode(mode === "isi" ? null : "isi")}
            >
              <Ikon nama="tambah" />
              {t("Isi saldo", "Top up")}
            </button>
            <button
              type="button"
              className={mode === "tarik" ? "btn btn-krem on" : "btn btn-kaca"}
              aria-pressed={mode === "tarik"}
              onClick={() => setMode(mode === "tarik" ? null : "tarik")}
            >
              <Ikon nama="bank" />
              {tarikLabel ?? t("Tarik ke bank", "Withdraw")}
            </button>
            {demoTools ? (
              <button
                type="button"
                className={
                  mode === "bayar" ? "btn btn-krem on" : "btn btn-kaca"
                }
                aria-pressed={mode === "bayar"}
                onClick={() => setMode(mode === "bayar" ? null : "bayar")}
              >
                <Ikon nama="qris" />
                {t("Bayar", "Pay")}
              </button>
            ) : null}
          </div>
        </div>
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

      {mode === "bayar" ? (
        <BayarQris
          saldo={balance}
          busy={busy}
          onBatal={() => setMode(null)}
          onBayar={({ payload, amount, toko }) =>
            run("bayar-qris", async () => {
              const paid = await call<{ id: string }>("/wallet/qris-simulasi", {
                body: { payload, amount },
              });
              setMode(null);
              setBukti({
                jenis: "bayar",
                jumlah: amount,
                selesai: true,
                nomor: paid.id,
                rincian: [[t("Ke", "To"), toko.merchantName]],
              });
            })
          }
        />
      ) : mode === null ? null : mode === "isi" ? (
        wallet?.topupAvailable ? (
          <IsiSaldo
            wallet={wallet}
            busy={busy}
            run={run}
            demoTools={demoTools}
            onLunas={onLunas}
          />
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
            onCancel={() => setMode(null)}
            onSend={(transfer) =>
              run("withdraw", async () => {
                const sent = await call<{ id: string; status: string }>(
                  "/wallet/withdrawals",
                  { body: transfer },
                );
                setMode(null);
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
            <h2>{t("Transaksi terakhir", "Latest transactions")}</h2>
          </div>
          <ul className="transaksi-geser">
            {wallet.transfers.slice(0, 10).map((row) => {
              const masuk = row.kind === "topup";
              const berhasil = row.status === "succeeded";
              return (
                <li key={row.id} className="transaksi-kartu">
                  <span className={masuk ? "ico l" : "ico"} aria-hidden="true">
                    <Ikon nama={masuk ? "unduh" : "kirim"} />
                  </span>
                  <b>{transferTitle(row, bhs)}</b>
                  <span className="k redup">
                    {formatDay(row.createdAt, bhs)}
                    {berhasil
                      ? ""
                      : row.status === "failed"
                        ? t(" · Gagal", " · Failed")
                        : t(" · Menunggu", " · Pending")}
                  </span>
                  <span
                    className={
                      masuk && berhasil
                        ? "b transaksi-masuk"
                        : "b transaksi-keluar"
                    }
                  >
                    {masuk ? "+" : "−"}
                    {tampil ? formatRupiah(row.amount) : "••••"}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
