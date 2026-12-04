"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { Layar } from "@/components/d/layar";
import { NumberTicker } from "@/components/hantui/number-ticker";
import type { LendingParams } from "@/lib/api";
import { Loading } from "../loading";
import { SignIn } from "./sign-in";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** The lender's saldo: top up, withdraw, and what moved (design Pendana-Saldo). */
export function SaldoPendana() {
  const { ready, authenticated } = usePrivy();
  if (ready && !authenticated) return <SignIn side="lender" />;
  if (!ready) {
    return (
      <Layar peran="pendana" judul="Saldo">
        <Loading label="Menyiapkan…" />
      </Layar>
    );
  }
  return <Saldo />;
}

function Saldo() {
  const { wallet, error, busy, run, call } = useOverview();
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
      sub="Isi saldo untuk mendanai, tarik kapan saja ke rekeningmu."
      atas={
        wallet ? (
          <div className="saldo-atas">
            <p className="k">Tersedia</p>
            <p className="n saldo-besar">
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
      {wallet ? (
        <WalletPanel
          wallet={wallet}
          busy={busy}
          run={run}
          demoTools={demoTools}
        />
      ) : error ? null : (
        <Loading label="Memuat saldo…" />
      )}
    </Layar>
  );
}
