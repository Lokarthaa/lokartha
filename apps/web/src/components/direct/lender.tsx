"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { TransaksiBerhasil } from "@/components/d/berhasil";
import { Layar } from "@/components/d/layar";
import {
  useDanaiSaldo,
  useTandaTanganSaldo,
} from "@/components/saldo-wallet-bind";
import { ApiError, type LendingParams } from "@/lib/api";
import { borrowerErrorMessage } from "@/lib/borrower-copy";
import {
  type DirectLoan,
  fundsFromWallet,
  type LenderMandate,
  type LenderMatch,
  type MandateLimits,
  type WalletClaimable,
} from "@/lib/direct";
import type { UsdcInfo } from "@/lib/wallet";
import { Loading } from "../loading";
import {
  ambilKeWallet,
  danaiDariWallet,
  danaiPakaiUsdc,
  KATA_LANGKAH,
  type LangkahWallet,
} from "./book-wallet";
import { IdentityCard } from "./borrower-screens";
import type { CatatanPublikData } from "./catatan-publik";
import { DompetRingkas } from "./dompet-ringkas";
import { DanaBerhasil, LenderHome, type SumberDana } from "./lender-screens";
import { MandatForm, type MandatIsian, MandatPanel } from "./mandat";
import { Gerbang } from "./pilih-peran";
import {
  pastikanTerhubung,
  setorDariWallet,
  useIkatOtomatis,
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
  const t = useT();
  const kepala = {
    judul: t(KEPALA[bagian].judul),
    sub: t(KEPALA[bagian].sub),
  };
  if (!ready) {
    return (
      <Layar peran="pendana" {...kepala}>
        <Loading label={t("Menyiapkan…", "Getting ready…")} />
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
    judul: { id: "Halo", en: "Hi" },
    sub: {
      id: "Usaha yang kamu danai dan uang yang sudah kembali.",
      en: "Businesses you've funded and the money that's come back.",
    },
  },
  jelajah: {
    judul: { id: "Pengajuan", en: "Applications" },
    sub: {
      id: "Pilih usaha yang mau kamu danai.",
      en: "Pick a business to fund.",
    },
  },
} as const;

function Lending({ bagian }: { bagian: "rak" | "jelajah" }) {
  const t = useT();
  const router = useRouter();
  const { user } = usePrivy();
  const nama = user?.google?.name?.split(" ")[0] ?? null;
  const { overview, wallet, error, busy, run, call } = useOverview();
  const danaiSaldo = useDanaiSaldo();
  const walletSendiri = useWalletSendiri();
  useIkatOtomatis(call, walletSendiri);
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
  // USDC in the wallet counts as Rupiah too: funding swaps it on the way.
  const [usdc, setUsdc] = useState<{ chainId: number; rupiah: number } | null>(
    null,
  );
  useEffect(() => {
    void saldoLokartha;
    if (!alamat) {
      setUsdc(null);
      return;
    }
    call<UsdcInfo>(`/wallet/usdc?from=${alamat}`)
      .then((r) =>
        setUsdc({
          chainId: r.chainId,
          // A little under the live rate, so a small move does not fail the swap.
          rupiah:
            r.balance === null
              ? 0
              : Math.floor((Number(r.balance) / 1e6) * r.idrPerUsdc * 0.99),
        }),
      )
      .catch(() => setUsdc(null));
  }, [call, alamat, saldoLokartha]);
  const diUsdc = usdc?.rupiah ?? 0;
  const [langkah, setLangkah] = useState<LangkahWallet | null>(null);
  // Shown after a share went in, until the lender closes it.
  const [berhasil, setBerhasil] = useState<{
    usaha: string;
    jumlah: number;
    sumber: SumberDana;
    txHash: string | null;
  } | null>(null);
  // Shown after returns or a refund went to the wallet.
  const [diambil, setDiambil] = useState<{
    usaha: string;
    jumlah: number;
    jenis: "claim" | "refund";
    txHash: string;
  } | null>(null);
  const [klaim, setKlaim] = useState<Record<string, WalletClaimable>>({});
  // What each wallet-funded loan can hand back now, read from the book.
  const lending = overview?.lending;
  useEffect(() => {
    const milikWallet = (lending ?? []).filter(
      (loan) => (loan.myWalletShare ?? 0) > 0 && loan.chain,
    );
    if (milikWallet.length === 0) return;
    let batal = false;
    Promise.all(
      milikWallet.map(async (loan) => [
        loan.id,
        await call<WalletClaimable>(`/direct-loans/${loan.id}/claimable`),
      ]),
    )
      .then((pairs) => {
        if (!batal) setKlaim(Object.fromEntries(pairs));
      })
      .catch(() => {});
    return () => {
      batal = true;
    };
  }, [call, lending]);
  const [demoTools, setDemoTools] = useState(false);
  const [identity, setIdentity] = useState<
    "pending" | "verified" | "failed" | null
  >(null);
  const muatCatatan = useCallback(
    (loanId: string) =>
      call<CatatanPublikData>(`/direct-loans/${loanId}/public-record`),
    [call],
  );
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

  // The lender's standing mandate and what it matched (undefined while loading).
  const [mandat, setMandat] = useState<{
    mandate: LenderMandate | null;
    limits: MandateLimits;
    saldoOnchain: boolean;
  } | null>(null);
  const [cocok, setCocok] = useState<LenderMatch[]>([]);
  const [aturMandat, setAturMandat] = useState(false);
  const [lewati, setLewati] = useState(false);
  const [salahMandat, setSalahMandat] = useState<string | null>(null);
  const tandatangani = useTandaTanganSaldo();
  const muatMandat = useCallback(async () => {
    const [m, daftar] = await Promise.all([
      call<{
        mandate: LenderMandate | null;
        limits: MandateLimits;
        saldoOnchain: boolean;
      }>("/lender-mandate"),
      call<LenderMatch[]>("/matches"),
    ]);
    setMandat(m);
    setCocok(daftar);
  }, [call]);
  useEffect(() => {
    if (identity !== "verified") return;
    muatMandat().catch(() => {});
    // New matches arrive while the page is open.
    const id = window.setInterval(() => {
      if (!document.hidden) muatMandat().catch(() => {});
    }, 15_000);
    return () => window.clearInterval(id);
  }, [identity, muatMandat]);
  const simpanMandat = (isian: MandatIsian) =>
    run("mandat", async () => {
      setSalahMandat(null);
      try {
        let permit: { deadline: number; signature: `0x${string}` } | undefined;
        if (mandat?.saldoOnchain && isian.mode === "auto") {
          // One signature: custody may take up to the allocation, never more.
          const ask = await call<{
            deadline: number;
            typedData: Parameters<typeof tandatangani>[0];
          }>("/lender-mandate/permit", {
            body: { allocation: isian.allocation },
          });
          permit = {
            deadline: ask.deadline,
            signature: (await tandatangani(ask.typedData)) as `0x${string}`,
          };
        }
        await call("/lender-mandate", {
          method: "PUT",
          body: { ...isian, ...(permit ? { permit } : {}) },
        });
        await muatMandat();
        setAturMandat(false);
      } catch (cause) {
        setSalahMandat(borrowerErrorMessage(cause));
        throw cause;
      }
    });

  const infoIdrx = (address: string) =>
    call<{
      chainId: number;
      token: `0x${string}`;
      custody: `0x${string}`;
    }>(`/wallet/idrx?address=${address}`);

  if (!overview) {
    return (
      <Layar
        peran="pendana"
        judul={t(KEPALA[bagian].judul)}
        sub={t(KEPALA[bagian].sub)}
      >
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label={t("Memuat…", "Loading…")} />
        )}
      </Layar>
    );
  }

  const kartuIdentitas = (
    <IdentityCard
      side="lender"
      status={identity ?? "pending"}
      busy={busy}
      peringatan={
        error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : null
      }
      onStart={() =>
        run("identity", async () => {
          const here = window.location.origin;
          const session = await call<{ url: string }>("/identity/session", {
            body: here.startsWith("https://")
              ? { returnUrl: `${here}/lend` }
              : {},
          });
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
  );

  // Verified identity comes first: until then the lender sees only this screen, like a borrower.
  if (identity === null) {
    return (
      <Layar
        peran="pendana"
        judul={t(KEPALA[bagian].judul)}
        sub={t(KEPALA[bagian].sub)}
      >
        <Loading label={t("Memuat…", "Loading…")} />
      </Layar>
    );
  }
  if (identity !== "verified") return kartuIdentitas;

  // First visit after the identity check: ask how they fund, once.
  if (
    mandat &&
    (aturMandat || (mandat.mandate === null && !lewati && bagian === "rak"))
  ) {
    return (
      <MandatForm
        awal={mandat.mandate}
        limits={mandat.limits}
        saldoOnchain={mandat.saldoOnchain}
        busy={busy}
        error={salahMandat}
        onSimpan={simpanMandat}
        {...(mandat.mandate
          ? { onBatal: () => setAturMandat(false) }
          : { onLewati: () => setLewati(true) })}
      />
    );
  }

  const panelMandat = mandat ? (
    <MandatPanel
      mandat={mandat.mandate}
      matches={cocok}
      busy={busy}
      onAtur={() => setAturMandat(true)}
      onUbah={() => setAturMandat(true)}
      onJeda={(active) =>
        run("jeda", async () => {
          await call("/lender-mandate/active", { body: { active } });
          await muatMandat();
        })
      }
      onTolak={(m) =>
        run(`cocok:${m.id}`, async () => {
          await call(`/matches/${m.id}/decline`, { body: {} });
          await muatMandat();
        })
      }
      onDanai={(m) =>
        run(`cocok:${m.id}`, async () => {
          try {
            await call(`/matches/${m.id}/approve`, { body: {} });
          } catch (cause) {
            // The saldo is on chain: the saldo wallet signs this share.
            if (
              !(
                cause instanceof ApiError && cause.code === "SIGNATURE_REQUIRED"
              )
            ) {
              throw cause;
            }
            await danaiSaldo(
              m.loanId,
              m.amount,
              m.product === "invoice" ? undefined : m.aprBps,
            );
          }
          await muatMandat();
          setBerhasil({
            usaha: m.businessName,
            jumlah: m.amount,
            sumber: "saldo",
            txHash: null,
          });
        })
      }
    />
  ) : null;

  // Funds one request from the source the lender picked.
  const danai = async (
    id: string,
    amount: number,
    sumber?: SumberDana,
    /** The rate the share lends at; undefined for an invoice. */
    aprBps?: number,
  ): Promise<string | null> => {
    const loan: DirectLoan | undefined = overview.open.find(
      (row) => row.id === id,
    );
    // The lender picked one source: use that one and nothing else.
    if (sumber === "saldo") {
      await danaiSaldo(id, amount, aprBps);
      return null;
    }
    if (sumber === "usdc") {
      if (!walletSendiri || !usdc) {
        throw new Error(
          t(
            "USDC di wallet-mu belum terbaca. Coba lagi.",
            "We couldn't read the USDC in your wallet yet. Try again.",
          ),
        );
      }
      await pastikanTerhubung(call, walletSendiri);
      try {
        return await danaiPakaiUsdc(call, walletSendiri, {
          chainId: usdc.chainId,
          loanId: id,
          rupiah: amount,
          aprBps,
          onLangkah: setLangkah,
        });
      } finally {
        setLangkah(null);
      }
    }
    if (
      sumber === "idrx" &&
      walletSendiri &&
      !(
        loan?.chain?.loanId &&
        loan.chain.bookAddress &&
        fundsFromWallet(loan, true)
      )
    ) {
      // Not on the public book: bring exactly this amount over from the wallet, then fund.
      await pastikanTerhubung(call, walletSendiri);
      const info = await infoIdrx(walletSendiri.address);
      let setoran: string | null = null;
      const masuk = await setorDariWallet(
        call,
        walletSendiri,
        info,
        amount,
        (hash) => {
          setoran = hash;
        },
      );
      if (!masuk) {
        throw new Error(
          t(
            "Setoran dari wallet belum terbaca. Coba lagi sebentar.",
            "We couldn't see the deposit from your wallet yet. Try again in a moment.",
          ),
        );
      }
      await danaiSaldo(id, amount, aprBps);
      // The wallet's own transaction: its IDRX going to Lokartha.
      return setoran;
    }
    // On the public book: straight from the wallet, the saldo stays as it is.
    if (
      walletSendiri &&
      diWallet > 0 &&
      loan?.chain?.loanId &&
      loan.chain.bookAddress &&
      fundsFromWallet(loan, true)
    ) {
      await pastikanTerhubung(call, walletSendiri);
      const info = await infoIdrx(walletSendiri.address);
      try {
        const { txHash } = await danaiDariWallet(call, walletSendiri, {
          chainId: info.chainId,
          token: info.token,
          book: loan.chain.bookAddress as `0x${string}`,
          chainLoanId: loan.chain.loanId as `0x${string}`,
          loanId: id,
          rupiah: amount,
          aprBps,
          onLangkah: setLangkah,
        });
        return txHash;
      } finally {
        setLangkah(null);
      }
    }
    // "Ya, danai" is only pressable after agreeing to the risk.
    // Short on saldo but holding IDRX in the connected wallet: bring the difference over first.
    const kurang = amount - (wallet?.balance ?? 0);
    // Short, and the wallet holds USDC rather than IDRX: swap and fund in one signature.
    if (kurang > 0 && walletSendiri && diWallet < kurang && usdc) {
      await pastikanTerhubung(call, walletSendiri);
      try {
        return await danaiPakaiUsdc(call, walletSendiri, {
          chainId: usdc.chainId,
          loanId: id,
          rupiah: amount,
          aprBps,
          onLangkah: setLangkah,
        });
      } finally {
        setLangkah(null);
      }
    }
    let setoran: string | null = null;
    if (kurang > 0 && walletSendiri) {
      await pastikanTerhubung(call, walletSendiri);
      const info = await infoIdrx(walletSendiri.address);
      const masuk = await setorDariWallet(
        call,
        walletSendiri,
        info,
        kurang,
        (hash) => {
          setoran = hash;
        },
      );
      if (!masuk)
        throw new Error(
          t(
            "Setoran dari wallet belum terbaca. Coba lagi sebentar.",
            "We couldn't see the deposit from your wallet yet. Try again in a moment.",
          ),
        );
    }
    await danaiSaldo(id, amount, aprBps);
    return setoran;
  };

  return (
    <LenderHome
      nama={nama}
      overview={overview}
      saldo={wallet?.balance ?? 0}
      daya={(wallet?.balance ?? 0) + Math.max(diWallet, diUsdc)}
      // Book loans go straight from the wallet only when it holds IDRX.
      dayaWallet={walletSendiri && diWallet > 0 ? diWallet : null}
      sumber={walletSendiri ? { idrx: diWallet, usdc: diUsdc } : undefined}
      klaim={klaim}
      langkah={langkah ? KATA_LANGKAH[langkah] : null}
      onAmbil={(id, jenis) =>
        run(`ambil:${id}`, async () => {
          const loan = overview.lending.find((row) => row.id === id);
          if (!walletSendiri || !loan?.chain?.loanId || !loan.chain.bookAddress)
            throw new Error(
              t(
                "Sambungkan wallet yang kamu pakai untuk mendanai.",
                "Connect the wallet you use to fund.",
              ),
            );
          await pastikanTerhubung(call, walletSendiri);
          const info = await infoIdrx(walletSendiri.address);
          const tujuan = {
            chainId: info.chainId,
            book: loan.chain.bookAddress as `0x${string}`,
            chainLoanId: loan.chain.loanId as `0x${string}`,
            loanId: id,
            jenis,
            onLangkah: setLangkah,
          };
          let jumlah = 0;
          let txHash: string | null = null;
          try {
            if (loan.product === "invoice") {
              // An invoice is taken out per proof the wallet holds now.
              for (const token of klaim[id]?.tokens ?? []) {
                const ada =
                  jenis === "refund"
                    ? token.refundable.rupiah
                    : token.claimable.rupiah;
                if (ada <= 0) continue;
                txHash = await ambilKeWallet(call, walletSendiri, {
                  ...tujuan,
                  tokenId: token.tokenId,
                });
                jumlah += ada;
              }
            } else {
              const ada = klaim[id];
              jumlah =
                (jenis === "refund" ? ada?.refundable.rupiah : ada?.rupiah) ??
                0;
              txHash = await ambilKeWallet(call, walletSendiri, tujuan);
            }
          } finally {
            setLangkah(null);
          }
          if (txHash) {
            setDiambil({ usaha: loan.businessName, jumlah, jenis, txHash });
          }
        })
      }
      atas={
        <>
          <DompetRingkas />
          {panelMandat}
        </>
      }
      busy={busy}
      verified={identity === "verified"}
      bagian={bagian}
      onTopUp={() => router.push("/saldo")}
      muatCatatan={muatCatatan}
      onFund={(id, amount, sumber, aprBps) =>
        run(`fund:${id}`, async () => {
          const usaha =
            overview.open.find((row) => row.id === id)?.businessName ?? "";
          const txHash = await danai(id, amount, sumber, aprBps);
          setBerhasil({
            usaha,
            jumlah: amount,
            sumber: sumber ?? "saldo",
            txHash,
          });
        })
      }
    >
      {diambil ? (
        <TransaksiBerhasil
          judul={
            diambil.jenis === "claim"
              ? t("Hasil masuk ke wallet", "Returns sent to your wallet")
              : t("Dana kembali ke wallet", "Refund sent to your wallet")
          }
          jumlah={diambil.jumlah}
          pesan={t(
            `Dari ${diambil.usaha}. Uangnya sudah ada di wallet-mu.`,
            `From ${diambil.usaha}. The money is in your wallet.`,
          )}
          label={t("Diterima", "Received")}
          rincian={[
            [
              t("Jenis", "Type"),
              diambil.jenis === "claim"
                ? t("Ambil hasil", "Take returns")
                : t("Ambil dana kembali", "Take refund"),
            ],
            [t("Usaha", "Business"), diambil.usaha],
            [t("Ke", "To"), "Wallet"],
          ]}
          txHash={diambil.txHash}
          tombol={t("Selesai", "Done")}
          onTutup={() => setDiambil(null)}
        />
      ) : null}
      {berhasil ? (
        <DanaBerhasil
          usaha={berhasil.usaha}
          jumlah={berhasil.jumlah}
          sumber={berhasil.sumber}
          txHash={berhasil.txHash}
          onTutup={() => setBerhasil(null)}
        />
      ) : null}
      {error ? (
        <p className="notice error lender-error" role="alert">
          {error}
        </p>
      ) : null}
    </LenderHome>
  );
}
