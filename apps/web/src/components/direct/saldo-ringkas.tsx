"use client";

import Link from "next/link";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { formatDay, formatRupiah } from "@/lib/loan";
import { transferTitle, type WalletView } from "@/lib/wallet";

/** What came in and went out of the saldo this calendar month. */
export function arusBulanIni(
  wallet: WalletView,
  now: Date = new Date(),
): { masuk: number; keluar: number } {
  const bulan = now.toISOString().slice(0, 7);
  let masuk = 0;
  let keluar = 0;
  for (const row of wallet.transfers) {
    if (row.status !== "succeeded" || !row.createdAt.startsWith(bulan)) {
      continue;
    }
    if (row.kind === "topup") masuk += row.amount;
    else keluar += row.amount;
  }
  return { masuk, keluar };
}

/**
 * The saldo on the borrower's Home, in short: how much, what moved this
 * month and the latest movement. Topping up and sending live on the Bayar tab.
 */
export function SaldoRingkas({ wallet }: { wallet: WalletView }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const { masuk, keluar } = arusBulanIni(wallet);
  const terakhir = wallet.transfers[0];
  const menunggu = wallet.transfers.filter(
    (row) => row.status === "pending",
  ).length;
  return (
    <section className="kartu p saldo-ringkas" aria-labelledby="saldo-ringkas">
      <div className="saldo-ringkas-atas">
        <div>
          <h2 id="saldo-ringkas" className="kk b redup">
            {t("Saldo kamu", "Your balance")}
          </h2>
          <p className="n">{formatRupiah(wallet.balance)}</p>
        </div>
        <Link className="btn btn-krem btn-k" href="/bayar#saldo">
          {t("Isi atau kirim", "Top up or send")}
          <Ikon nama="lanjut" />
        </Link>
      </div>
      <div className="saldo-ringkas-arus">
        <div>
          <span className="k redup">
            {t("Masuk bulan ini", "In this month")}
          </span>
          <b className="masuk">+{formatRupiah(masuk)}</b>
        </div>
        <div>
          <span className="k redup">
            {t("Keluar bulan ini", "Out this month")}
          </span>
          <b>−{formatRupiah(keluar)}</b>
        </div>
      </div>
      {terakhir ? (
        <p className="k redup saldo-ringkas-akhir">
          {t("Terakhir", "Latest")}: {transferTitle(terakhir, bhs)} ·{" "}
          {terakhir.kind === "topup" ? "+" : "−"}
          {formatRupiah(terakhir.amount)} · {formatDay(terakhir.createdAt, bhs)}
          {menunggu > 0
            ? t(
                ` · ${menunggu} masih diproses`,
                ` · ${menunggu} still processing`,
              )
            : ""}
        </p>
      ) : null}
    </section>
  );
}
