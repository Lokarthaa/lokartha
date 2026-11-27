"use client";

import QRCode from "qrcode";
import { useState } from "react";
import { pendingTopup } from "@/lib/direct";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { BANKS, type Bank, TOPUP, type WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";

/** Saldo, top-up by QR, and withdrawal to a bank account. */
export function WalletPanel({
  wallet,
  busy,
  run,
  demoTools = false,
}: {
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: a top-up code can be marked as paid. */
  demoTools?: boolean;
}) {
  const call = useApi();
  const [amount, setAmount] = useState(String(TOPUP.min));
  const [qr, setQr] = useState<{ id: string; image: string } | null>(null);
  const [showWithdraw, setShowWithdraw] = useState(false);
  const [withdraw, setWithdraw] = useState<{
    amount: string;
    bank: Bank;
    accountNumber: string;
    accountHolder: string;
  }>({
    amount: "100000",
    bank: BANKS[0],
    accountNumber: "",
    accountHolder: "",
  });
  const topup = Number(amount.replace(/\D/g, "")) || 0;
  const out = Number(withdraw.amount.replace(/\D/g, "")) || 0;
  const balance = wallet?.balance ?? 0;

  return (
    <section className="task wallet-panel" aria-labelledby="saldo">
      <div className="wallet-head">
        <div>
          <span className="muted">Saldo kamu</span>
          <h2 id="saldo">{formatRupiah(balance)}</h2>
        </div>
      </div>

      {wallet?.topupAvailable ? (
        <div className="form">
          <label>
            Nominal isi saldo (Rp)
            <input
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <span className="muted">
              {formatRupiah(TOPUP.min)} sampai {formatRupiah(TOPUP.max)}
            </span>
          </label>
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
              const created = await call<{
                id: string;
                qrString: string;
                amount: number;
              }>("/wallet/topups", { body: { amount: topup } });
              setQr({
                id: created.id,
                image: await QRCode.toDataURL(created.qrString, {
                  margin: 1,
                  width: 240,
                }),
              });
            })
          }
        >
          {busy === "topup" ? "Membuat kode…" : "Isi saldo"}
        </button>
      ) : null}

      {qr && pendingTopup(wallet, qr.id) ? (
        <figure className="qr">
          {/* A data URL made in the browser: next/image adds nothing here. */}
          <img
            src={qr.image}
            alt="Kode QR untuk membayar isi saldo"
            width={240}
          />
          <figcaption className="muted">
            Pindai dengan aplikasi bank atau dompet digital. Saldo masuk sendiri
            setelah dibayar.
          </figcaption>
          {demoTools ? (
            <button
              type="button"
              className="button small"
              disabled={busy !== null}
              onClick={() =>
                run("topup-sim", async () => {
                  await call(`/wallet/topups/${qr.id}/simulate`, { body: {} });
                })
              }
            >
              {busy === "topup-sim"
                ? "Memproses…"
                : "Mode tes: tandai terbayar"}
            </button>
          ) : null}
        </figure>
      ) : qr ? (
        <p className="notice success">
          Pembayaran diterima, saldo sudah masuk.
        </p>
      ) : null}

      {showWithdraw ? (
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            run("withdraw", async () => {
              await call("/wallet/withdrawals", {
                body: {
                  amount: out,
                  bank: withdraw.bank,
                  accountNumber: withdraw.accountNumber,
                  accountHolder: withdraw.accountHolder,
                },
              });
              setShowWithdraw(false);
            });
          }}
        >
          <label>
            Nominal tarik (Rp)
            <input
              inputMode="numeric"
              value={withdraw.amount}
              onChange={(e) =>
                setWithdraw({ ...withdraw, amount: e.target.value })
              }
            />
          </label>
          <label>
            Bank
            <select
              value={withdraw.bank}
              onChange={(e) =>
                setWithdraw({ ...withdraw, bank: e.target.value as Bank })
              }
            >
              {BANKS.map((bank) => (
                <option key={bank} value={bank}>
                  {bank}
                </option>
              ))}
            </select>
          </label>
          <label>
            Nomor rekening
            <input
              inputMode="numeric"
              value={withdraw.accountNumber}
              onChange={(e) =>
                setWithdraw({ ...withdraw, accountNumber: e.target.value })
              }
            />
          </label>
          <label>
            Nama pemilik rekening
            <input
              value={withdraw.accountHolder}
              onChange={(e) =>
                setWithdraw({ ...withdraw, accountHolder: e.target.value })
              }
            />
          </label>
          <button
            type="submit"
            className="button primary block"
            disabled={
              busy !== null ||
              out <= 0 ||
              out > balance ||
              withdraw.accountNumber.trim() === "" ||
              withdraw.accountHolder.trim() === ""
            }
          >
            {busy === "withdraw" ? "Mengirim…" : `Tarik ${formatRupiah(out)}`}
          </button>
        </form>
      ) : (
        <button
          type="button"
          className="button block"
          disabled={busy !== null || balance <= 0}
          onClick={() => setShowWithdraw(true)}
        >
          Tarik ke rekening bank
        </button>
      )}

      {wallet && wallet.transfers.length > 0 ? (
        <details className="fold">
          <summary>Riwayat isi dan tarik</summary>
          <ul className="rows">
            {wallet.transfers.slice(0, 5).map((row) => (
              <li key={row.id}>
                <span>
                  {row.kind === "topup" ? "Isi saldo" : "Tarik saldo"}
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
