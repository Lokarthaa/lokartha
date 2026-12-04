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
import {
  pastikanTerhubung,
  setorDariWallet,
  useWalletSendiri,
} from "./saldo-wallet";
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
  const walletSendiri = useWalletSendiri();
  const alamat = walletSendiri?.address ?? null;
  const [diWallet, setDiWallet] = useState(0);
  const saldoLokartha = wallet?.balance;
  useEffect(() => {
    // Read again whenever the saldo moves, e.g. after funding pulled IDRX out of the wallet.
    void saldoLokartha;
    if (!alamat) {
      setDiWallet(0);
      return;
    }
    call<{ balance: string | null }>(`/wallet/idrx?address=${alamat}`)
      .then((r) =>
        setDiWallet(r.balance === null ? 0 : Number(BigInt(r.balance) / 100n)),
      )
      .catch(() => {});
  }, [call, alamat, saldoLokartha]);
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
      daya={(wallet?.balance ?? 0) + diWallet}
      atas={<DompetRingkas />}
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
          // Short on saldo but holding IDRX in the connected wallet: bring the difference over first.
          const kurang = amount - (wallet?.balance ?? 0);
          if (kurang > 0 && walletSendiri) {
            await pastikanTerhubung(call, walletSendiri);
            const info = await call<{
              chainId: number;
              token: `0x${string}`;
              custody: `0x${string}`;
            }>(`/wallet/idrx?address=${walletSendiri.address}`);
            const masuk = await setorDariWallet(
              call,
              walletSendiri,
              info,
              kurang,
            );
            if (!masuk)
              throw new Error(
                "Setoran dari wallet belum terbaca. Coba lagi sebentar.",
              );
          }
          await call(`/direct-loans/${id}/fund`, {
            body: { amount, riskAccepted: true },
          });
        })
      }
    >
      {error ? (
        <p className="notice error lender-error" role="alert">
          {error}
        </p>
      ) : null}
    </LenderHome>
  );
}
