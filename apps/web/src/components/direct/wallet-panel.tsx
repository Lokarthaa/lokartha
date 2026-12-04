"use client";

import { useState } from "react";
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

/** Saldo: top up on a payment page, or send it out (design Pendana-Saldo). */
export function WalletPanel({
  wallet,
  busy,
  run,
  demoTools = false,
  kepala = true,
  tarikLabel = "Tarik ke bank",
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
  const call = useApi();
  const [mode, setMode] = useState<"isi" | "tarik">("isi");
  const [amount, setAmount] = useState(String(500_000));
  const topup = Number(digitsOf(amount)) || 0;
  const balance = wallet?.balance ?? 0;
  const unpaid = wallet?.transfers.find(
    (row) => row.status === "pending" && row.paymentUrl,
  );
  const salah = topup < TOPUP.min || topup > TOPUP.max;

  return (
    <section className="dompet" aria-labelledby="saldo">
      {kepala ? (
        <div className="kartu p dompet-kepala">
          <h2 id="saldo" className="kk b redup">
            Saldo kamu
          </h2>
          <p className="n">{formatRupiah(balance)}</p>
        </div>
      ) : (
        <h2 id="saldo" className="visually-hidden">
          Isi atau tarik saldo
        </h2>
      )}

      <div className="pil">
        <button
          type="button"
          className={mode === "isi" ? "on" : undefined}
          aria-pressed={mode === "isi"}
          onClick={() => setMode("isi")}
        >
          Isi saldo
        </button>
        <button
          type="button"
          className={mode === "tarik" ? "on" : undefined}
          aria-pressed={mode === "tarik"}
          onClick={() => setMode("tarik")}
        >
          {tarikLabel}
        </button>
      </div>

      {unpaid ? (
        <div className="info">
          <Ikon nama="info" />
          <p>
            Pembayaran {formatRupiah(unpaid.amount)} belum diselesaikan.{" "}
            <a href={unpaid.paymentUrl as string}>Lanjutkan bayar</a>. Kalau
            sudah bayar, saldo masuk sendiri.
          </p>
        </div>
      ) : null}

      {mode === "isi" ? (
        wallet?.topupAvailable ? (
          <div className="dompet-isi">
            <div className="kartu p">
              <label className="lbl" htmlFor="isi-saldo">
                Nominal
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
                {formatRupiah(TOPUP.min)} sampai {formatRupiah(TOPUP.max)}. Di
                halaman berikutnya kamu pilih sendiri cara bayarnya.
              </p>
              {demoTools ? (
                <p className="bantu">
                  Mode tes: di halaman bayar ada tombol untuk pura-pura
                  membayar.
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
                  const created = await call<{ paymentUrl: string }>(
                    "/wallet/topups",
                    {
                      body: {
                        amount: topup,
                        returnUrl: `${origin}${pathname}`,
                      },
                    },
                  );
                  window.location.assign(created.paymentUrl);
                })
              }
            >
              {busy === "topup" ? "Membuka…" : `Isi ${formatRupiah(topup)}`}
            </button>
          </div>
        ) : (
          <p className="info">Isi saldo belum tersedia.</p>
        )
      ) : (
        <div className="kartu p">
          <SendForm
            balance={balance}
            busy={busy}
            onCancel={() => setMode("isi")}
            onSend={(transfer) =>
              run("withdraw", async () => {
                await call("/wallet/withdrawals", { body: transfer });
                setMode("isi");
              })
            }
          />
        </div>
      )}

      {wallet && wallet.transfers.length > 0 ? (
        <>
          <div className="bag">
            <h2>Riwayat</h2>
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
                    <b>{transferTitle(row)}</b>
                    <span>
                      {row.status === "succeeded"
                        ? ""
                        : row.status === "failed"
                          ? "Gagal · "
                          : "Menunggu · "}
                      {formatDay(row.createdAt)}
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
        </>
      ) : null}
    </section>
  );
}
