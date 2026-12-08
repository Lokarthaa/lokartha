"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import type { LendingParams } from "@/lib/api";
import { Loading } from "../loading";
import { BuktiOnchain } from "./bukti-onchain";
import { Gerbang } from "./pilih-peran";
import { SaldoWallet, useIkatOtomatis, useWalletSendiri } from "./saldo-wallet";
import { useOverview } from "./use-overview";
import { RailDompet, WalletPanel } from "./wallet-panel";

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
      judul={t("Dompet", "Wallet")}
      sub={t(
        "Saldo Lokartha, rekening tertaut, dan aktivitasmu.",
        "Your Lokartha balance, linked accounts and activity.",
      )}
      hias="awan"
      polos
      aksiAtas={
        <span className="chip c-r">
          <Ikon nama="aman" />{" "}
          {t(
            "Diamankan mitra payment gateway",
            "Secured by our payment gateway partner",
          )}
        </span>
      }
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
          ketSaldo={t(
            "Siap untuk mendanai usaha.",
            "Ready to fund businesses.",
          )}
          bayarItems={[
            {
              id: "danai",
              judul: t("Danai pengajuan", "Fund a request"),
              sub: t(
                "Pilih usaha di Jelajah, bayar dari saldo",
                "Pick a business in Explore, pay from your balance",
              ),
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
            "Punya wallet kripto sendiri? Sambungkan",
            "Have your own crypto wallet? Connect it",
          )}
        </button>
      ) : null}
    </Layar>
  );
}
