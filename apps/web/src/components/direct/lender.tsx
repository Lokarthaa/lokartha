"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import type { WalletView } from "@/lib/wallet";
import { Loading } from "../loading";
import { LenderHome } from "./lender-screens";
import { SignIn } from "./sign-in";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** Level 1, the lender side: fill a saldo, pick a request, fund it, watch it come back. */
export function DirectLender() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="lender" />;
  return <Lending />;
}

function Lending() {
  const { overview, error, busy, run, call } = useOverview();
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const loadWallet = useCallback(
    () =>
      call<WalletView>("/wallet")
        .then(setWallet)
        .catch(() => setWallet(null)),
    [call],
  );

  useEffect(() => {
    loadWallet();
  }, [loadWallet]);

  if (!overview) {
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label="Memuat…" />
    );
  }

  const walletRun: typeof run = async (label, action) => {
    await run(label, action);
    await loadWallet();
  };

  return (
    <>
      {error ? (
        <p className="notice error lender-error" role="alert">
          {error}
        </p>
      ) : null}
      <LenderHome
        overview={overview}
        busy={busy}
        onFund={(id, amount) =>
          walletRun(`fund:${id}`, async () => {
            await call(`/direct-loans/${id}/fund`, { body: { amount } });
          })
        }
      />
      <WalletPanel wallet={wallet} busy={busy} run={walletRun} />
    </>
  );
}
