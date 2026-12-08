"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import type { LendingParams } from "@/lib/api";
import { Loading } from "../loading";
import { BuktiOnchain } from "./bukti-onchain";
import { Gerbang } from "./pilih-peran";
import { SaldoWallet, useIkatOtomatis, useWalletSendiri } from "./saldo-wallet";
import { useOverview } from "./use-overview";
import { RailDompet, usahaDariPinjaman, WalletPanel } from "./wallet-panel";

/** The lender's saldo: top up, withdraw, and what moved (design Pendana-Saldo). */
export function SaldoPendana() {
  // Gerbang opens at once with the side seen before; Privy need not have loaded.
  return (
    <Gerbang peran="lender">
      <Saldo />
    </Gerbang>
  );
}

function Saldo() {
  const t = useT();
  const { linkWallet } = usePrivy();
  const { overview, wallet, error, busy, run, call, reload } = useOverview();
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
      judul={t("Dompet", "Wallet")}
      hias="awan"
      polos
      rail={<RailDompet />}
    >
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
        <WalletPanel
          wallet={wallet}
          busy={busy}
          run={run}
          demoTools={demoTools}
          ketSaldo={t("Siap buat danai usaha.", "Ready to fund businesses.")}
          usaha={usahaDariPinjaman(overview?.lending ?? [])}
          bayarItems={[
            {
              id: "danai",
              judul: t("Danai usaha", "Fund a business"),
              sub: t("Pilih di Jelajah", "Pick one in Explore"),
              ikon: "hati",
              warna: "var(--daisy-muda)",
              href: "/lend/jelajah",
            },
          ]}
        />
      ) : error ? null : (
        <Loading label={t("Memuat saldo…", "Loading balance…")} />
      )}
      {wallet ? <BuktiOnchain /> : null}
      {wallet && !walletSendiri ? (
        <button
          type="button"
          className="link"
          style={{ alignSelf: "center" }}
          onClick={() => linkWallet()}
        >
          {t(
            "Punya wallet sendiri? Sambungin di sini",
            "Got your own wallet? Connect it here",
          )}
        </button>
      ) : null}
    </Layar>
  );
}
