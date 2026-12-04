"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Layar } from "@/components/d/layar";
import type { LendingParams } from "@/lib/api";
import { Loading } from "../loading";
import { IdentityCard } from "./borrower-screens";
import { DompetRingkas } from "./dompet-ringkas";
import { LenderHome } from "./lender-screens";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";

/** Level 1, the lender side: fill a saldo, pick a request, fund it, watch it come back. */
export function DirectLender({
  bagian = "rak",
}: {
  bagian?: "rak" | "jelajah";
}) {
  const { ready } = usePrivy();
  const kepala = KEPALA[bagian];
  if (!ready) {
    return (
      <Layar peran="pendana" {...kepala}>
        <Loading label="Menyiapkan…" />
      </Layar>
    );
  }
  return (
    <Gerbang peran="lender">
      <Lending bagian={bagian} />
    </Gerbang>
  );
}

const KEPALA = {
  rak: {
    judul: "Halo",
    sub: "Usaha yang kamu danai dan uang yang sudah kembali.",
  },
  jelajah: {
    judul: "Pengajuan",
    sub: "Pilih usaha yang mau kamu danai.",
  },
} as const;

function Lending({ bagian }: { bagian: "rak" | "jelajah" }) {
  const router = useRouter();
  const { user } = usePrivy();
  const nama = user?.google?.name?.split(" ")[0] ?? null;
  const { overview, wallet, error, busy, run, call } = useOverview();
  const [demoTools, setDemoTools] = useState(false);
  const [identity, setIdentity] = useState<
    "pending" | "verified" | "failed" | null
  >(null);
  const loadIdentity = useCallback(
    () =>
      call<{ status: "pending" | "verified" | "failed" }>("/identity")
        .then((value) => setIdentity(value.status))
        .catch(() => setIdentity("pending")),
    [call],
  );

  useEffect(() => {
    call<LendingParams>("/lending/params")
      .then((params) => setDemoTools(params.demoTools))
      .catch(() => {});
    loadIdentity();
  }, [call, loadIdentity]);

  if (!overview) {
    return (
      <Layar peran="pendana" {...KEPALA[bagian]}>
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label="Memuat…" />
        )}
      </Layar>
    );
  }

  return (
    <LenderHome
      nama={nama}
      overview={overview}
      saldo={wallet?.balance ?? 0}
      busy={busy}
      verified={identity === "verified"}
      identity={
        identity !== null && identity !== "verified" ? (
          <div id="identitas">
            <IdentityCard
              side="lender"
              status={identity}
              busy={busy}
              onStart={() =>
                run("identity", async () => {
                  const here = window.location.origin;
                  const session = await call<{ url: string }>(
                    "/identity/session",
                    {
                      body: here.startsWith("https://")
                        ? { returnUrl: `${here}/lend` }
                        : {},
                    },
                  );
                  window.location.assign(session.url);
                })
              }
              onRefresh={() => run("refresh-identity", loadIdentity)}
              {...(demoTools
                ? {
                    onDemo: () =>
                      run("identity-demo", async () => {
                        await call("/identity/demo", { body: {} });
                        await loadIdentity();
                      }),
                  }
                : {})}
            />
          </div>
        ) : null
      }
      bagian={bagian}
      onTopUp={() => router.push("/saldo")}
      onFund={(id, amount) =>
        run(`fund:${id}`, async () => {
          // "Ya, danai" is only pressable after agreeing to the risk.
          await call(`/direct-loans/${id}/fund`, {
            body: { amount, riskAccepted: true },
          });
        })
      }
    >
      <DompetRingkas />
      {error ? (
        <p className="notice error lender-error" role="alert">
          {error}
        </p>
      ) : null}
    </LenderHome>
  );
}
