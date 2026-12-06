"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { Layar } from "@/components/d/layar";
import { NumberTicker } from "@/components/hantui/number-ticker";
import type { LendingParams } from "@/lib/api";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import { SaldoWallet, useIkatOtomatis, useWalletSendiri } from "./saldo-wallet";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** The lender's saldo: top up, withdraw, and what moved (design Pendana-Saldo). */
export function SaldoPendana() {
  const { ready } = usePrivy();
  if (!ready) {
    return (
      <Layar peran="pendana" judul="Saldo">
        <Loading label="Menyiapkan…" />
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
      judul="Saldo"
      hias="matahari"
      atas={
        wallet ? (
          <div className="saldo-atas">
            <p className="k">Tersedia</p>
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
            <p className="b">Punya wallet sendiri?</p>
            <p className="bantu">
              Sambungkan, lalu saldo IDRX di wallet-mu terbaca di sini dan kamu
              bisa setor atau tarik langsung, tanpa halaman bayar.
            </p>
            <button
              type="button"
              className="button btn btn-lebar"
              onClick={() => linkWallet()}
            >
              Sambungkan wallet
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
        <Loading label="Memuat saldo…" />
      )}
    </Layar>
  );
}
