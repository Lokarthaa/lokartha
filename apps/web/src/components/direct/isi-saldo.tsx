"use client";

import { useState } from "react";
import { useT } from "@/components/d/bahasa";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { TOPUP } from "@/lib/wallet";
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

/**
 * Isi saldo: type the amount, then pay on the payment gateway's page (QRIS,
 * bank transfer, e-wallet or a store). The saldo grows once Xendit reports it.
 */
export function IsiSaldo({ busy, run }: { busy: string | null; run: Run }) {
  const t = useT();
  const call = useApi();
  const [amount, setAmount] = useState(String(500_000));
  const nominal = Number(digitsOf(amount)) || 0;
  const salah = nominal < TOPUP.min || nominal > TOPUP.max;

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
