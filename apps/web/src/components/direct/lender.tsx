"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import type { LendingParams } from "@/lib/api";
import { Loading } from "../loading";
import { LenderHome } from "./lender-screens";
import { SignIn } from "./sign-in";
import { UsdcTopup } from "./usdc-topup";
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
  const { overview, wallet, error, busy, run, call } = useOverview();
  const [demoTools, setDemoTools] = useState(false);

  useEffect(() => {
    call<LendingParams>("/lending/params")
      .then((params) => setDemoTools(params.demoTools))
      .catch(() => {});
  }, [call]);

  if (!overview) {
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label="Memuat…" />
    );
  }

  return (
    <>
      {error ? (
        <p className="notice error lender-error" role="alert">
          {error}
        </p>
      ) : null}
      <LenderHome
        overview={overview}
        saldo={wallet?.balance ?? 0}
        busy={busy}
        onTopUp={() =>
          document
            .getElementById("saldo")
            ?.scrollIntoView({ behavior: "smooth" })
        }
        onFund={(id, amount) =>
          run(`fund:${id}`, async () => {
            // "Ya, danai" is only pressable after agreeing to the risk.
            await call(`/direct-loans/${id}/fund`, {
              body: { amount, riskAccepted: true },
            });
          })
        }
      >
        <WalletPanel
          wallet={wallet}
          busy={busy}
          run={run}
          demoTools={demoTools}
        />
        <UsdcTopup onDone={() => run("refresh", async () => {})} />
      </LenderHome>
    </>
  );
}
