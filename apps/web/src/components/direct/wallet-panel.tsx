"use client";

import { useState } from "react";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { TOPUP, transferTitle, type WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";
import { RupiahInput } from "../ui/rupiah-input";
import { SendForm } from "./send-form";

/** Saldo, top-up on a payment page, and transfers out. */
export function WalletPanel({
  wallet,
  busy,
  run,
  demoTools = false,
}: {
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: the payment page can simulate the payment. */
  demoTools?: boolean;
}) {
  const call = useApi();
  const [amount, setAmount] = useState(String(TOPUP.min));
  const [showWithdraw, setShowWithdraw] = useState(false);
  const topup = Number(amount.replace(/\D/g, "")) || 0;
  const balance = wallet?.balance ?? 0;
  const unpaid = wallet?.transfers.find(
    (row) => row.status === "pending" && row.paymentUrl,
  );

  return (
    <section className="task wallet-panel" aria-labelledby="saldo">
      <div className="wallet-head">
        <div>
          <h2 id="saldo">Saldo kamu</h2>
          <p className="angka-saldo">{formatRupiah(balance)}</p>
        </div>
      </div>

      {wallet?.topupAvailable ? (
        <div className="form">
          <RupiahInput
            label="Nominal isi saldo"
            value={amount}
            onChange={setAmount}
          >
            <span className="muted">
              {formatRupiah(TOPUP.min)} sampai {formatRupiah(TOPUP.max)}. Di
              halaman berikutnya kamu pilih sendiri cara bayarnya.
            </span>
          </RupiahInput>
        </div>
      ) : (
        <p className="notice">Isi saldo belum tersedia.</p>
      )}

      {wallet?.topupAvailable ? (
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null || topup < TOPUP.min || topup > TOPUP.max}
          onClick={() =>
            run("topup", async () => {
              const { origin, pathname } = window.location;
              const created = await call<{ paymentUrl: string }>(
                "/wallet/topups",
                { body: { amount: topup, returnUrl: `${origin}${pathname}` } },
              );
              window.location.assign(created.paymentUrl);
            })
          }
        >
          {busy === "topup" ? "Membuka…" : "Isi saldo"}
        </button>
      ) : null}
      {demoTools ? (
        <p className="muted small">
          Mode tes: di halaman bayar ada tombol untuk pura-pura membayar.
        </p>
      ) : null}
      {unpaid ? (
        <p className="notice">
          Pembayaran {formatRupiah(unpaid.amount)} belum diselesaikan.{" "}
          <a href={unpaid.paymentUrl as string}>Lanjutkan bayar</a>. Kalau sudah
          bayar, saldo masuk sendiri.
        </p>
      ) : null}

      {showWithdraw ? (
        <SendForm
          balance={balance}
          busy={busy}
          onCancel={() => setShowWithdraw(false)}
          onSend={(transfer) =>
            run("withdraw", async () => {
              await call("/wallet/withdrawals", { body: transfer });
              setShowWithdraw(false);
            })
          }
        />
      ) : (
        <button
          type="button"
          className="button block"
          disabled={busy !== null || balance <= 0}
          onClick={() => setShowWithdraw(true)}
        >
          Kirim uang / bayar supplier
        </button>
      )}

      {wallet && wallet.transfers.length > 0 ? (
        <details className="fold">
          <summary>Riwayat isi dan kirim</summary>
          <ul className="rows">
            {wallet.transfers.slice(0, 5).map((row) => (
              <li key={row.id}>
                <span>
                  {transferTitle(row)}
                  <span className="muted">
                    {row.status === "succeeded"
                      ? " · Selesai"
                      : row.status === "failed"
                        ? " · Gagal"
                        : " · Menunggu"}
                  </span>
                </span>
                <span>{formatRupiah(row.amount)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
