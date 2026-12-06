"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import { NumberTicker } from "@/components/hantui/number-ticker";
import type { LendingParams } from "@/lib/api";
import { formatDay, formatRupiah } from "@/lib/loan";
import { transferTitle, type WalletTransfer } from "@/lib/wallet";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import { SaldoWallet, useIkatOtomatis, useWalletSendiri } from "./saldo-wallet";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** The lender's saldo: top up, withdraw, and what moved (design Pendana-Saldo). */
export function SaldoPendana() {
  const t = useT();
  const { ready } = usePrivy();
  if (!ready) {
    return (
      <Layar peran="pendana" judul={t("Saldo", "Balance")}>
        <Loading label={t("Menyiapkan…", "Getting ready…")} />
      </Layar>
    );
  }
  return (
    <Gerbang peran="lender">
      <Saldo />
    </Gerbang>
  );
}

function Saldo() {
  const t = useT();
  const { linkWallet } = usePrivy();
  const { wallet, error, busy, run, call, reload } = useOverview();
  const walletSendiri = useWalletSendiri();
  const [terhubung, setTerhubung] = useState<string | null>(null);
  useEffect(() => {
    call<{ walletAddress: string | null }>("/me")
      .then((me) => setTerhubung(me.walletAddress))
      .catch(() => {});
  }, [call]);
  useIkatOtomatis(call, walletSendiri, () =>
    call<{ walletAddress: string | null }>("/me")
      .then((me) => setTerhubung(me.walletAddress))
      .catch(() => {}),
  );
  const [demoTools, setDemoTools] = useState(false);
  useEffect(() => {
    call<LendingParams>("/lending/params")
      .then((params) => setDemoTools(params.demoTools))
      .catch(() => {});
  }, [call]);

  return (
    <Layar
      peran="pendana"
      judul={t("Saldo", "Balance")}
      hias="matahari"
      chip={t("Saldo", "Balance")}
      {...(wallet ? { rail: <Aktivitas transfers={wallet.transfers} /> } : {})}
      atas={
        wallet ? (
          <div className="saldo-atas">
            <p className="k">{t("Tersedia", "Available")}</p>
            <p className="n">
              <NumberTicker
                value={wallet.balance}
                prefix="Rp"
                trigger="mount"
              />
            </p>
          </div>
        ) : null
      }
    >
      <div className="saldo-halaman" style={{ display: "contents" }}>
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : null}
        {wallet && walletSendiri ? (
          <SaldoWallet
            wallet={walletSendiri}
            saldo={wallet.balance}
            boundAddress={terhubung}
            transfers={wallet.transfers}
            onDone={() => {
              reload();
              call<{ walletAddress: string | null }>("/me")
                .then((me) => setTerhubung(me.walletAddress))
                .catch(() => {});
            }}
          />
        ) : wallet ? (
          <>
            <div className="kartu p">
              <p className="b">
                {t("Punya wallet sendiri?", "Have your own wallet?")}
              </p>
              <p className="bantu">
                {t(
                  "Sambungkan, lalu saldo IDRX di wallet-mu terbaca di sini dan kamu bisa setor atau tarik langsung, tanpa halaman bayar.",
                  "Connect it, and the IDRX in your wallet shows up here so you can deposit or withdraw directly, without a payment page.",
                )}
              </p>
              <button
                type="button"
                className="button btn btn-lebar"
                onClick={() => linkWallet()}
              >
                {t("Sambungkan wallet", "Connect wallet")}
              </button>
            </div>
            <WalletPanel
              wallet={wallet}
              busy={busy}
              run={run}
              demoTools={demoTools}
              kepala={false}
            />
          </>
        ) : error ? null : (
          <Loading label={t("Memuat saldo…", "Loading balance…")} />
        )}
      </div>
    </Layar>
  );
}

/** Desktop rail: what moved in and out of the saldo, newest first. */
function Aktivitas({ transfers }: { transfers: WalletTransfer[] }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  return (
    <section
      className="kartu dk-saja rail-aktivitas"
      aria-labelledby="aktivitas"
    >
      <h2 id="aktivitas" className="j4">
        {t("Aktivitas", "Activity")}
      </h2>
      {transfers.length === 0 ? (
        <p className="k redup">
          {t(
            "Isi atau tarik saldo, nanti tercatat di sini.",
            "Top up or withdraw, and it's recorded here.",
          )}
        </p>
      ) : (
        transfers.slice(0, 8).map((row) => {
          const masuk = row.kind === "topup";
          return (
            <div key={row.id} className="li">
              <span className={masuk ? "ico r" : "ico"} aria-hidden="true">
                <Ikon nama={masuk ? "unduh" : "serong"} />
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
        })
      )}
    </section>
  );
}
