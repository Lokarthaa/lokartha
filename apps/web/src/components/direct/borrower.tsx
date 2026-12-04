"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Layar } from "@/components/d/layar";
import { ApiError, demoProof, type LendingParams } from "@/lib/api";
import {
  type BorrowerStage,
  bankConnectPath,
  borrowerStage,
  type DirectLoan,
  showWallet,
} from "@/lib/direct";
import { Loading } from "../loading";
import {
  ApplyForm,
  BankPicker,
  BuyerWaitCard,
  ChooseProduct,
  DefaultedCard,
  ExpiredCard,
  IdentityCard,
  InvoiceApplyForm,
  MulaiLangkah,
  OfferCard,
  RakSelesai,
  RejectedCard,
  RepaidCard,
  RepayingCard,
  ScoringCard,
  VerifyCard,
  WaitingCard,
} from "./borrower-screens";
import { JourneyBar } from "./journey";
import { SignIn } from "./sign-in";
import { TelegramPanel, type Status as TelegramStatus } from "./telegram-panel";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** Level 1, the business side: identity, ask, wait for lenders, repay. */
export function DirectBorrower() {
  const { ready, authenticated } = usePrivy();
  if (!ready) {
    return (
      <Layar peran="peminjam" judul="Rak">
        <Loading label="Menyiapkan…" />
      </Layar>
    );
  }
  if (!authenticated) return <SignIn side="borrower" />;
  return <Borrowing />;
}

/** The sky header's words for each step of a loan. */
const JUDUL: Record<BorrowerStage["stage"], { judul: string; sub: string }> = {
  apply: {
    judul: "Ajukan pinjaman",
    sub: "Pilih jenisnya, lalu lihat cicilannya sebelum setuju.",
  },
  verify: {
    judul: "Cek usahamu",
    sub: "Kami lihat penjualanmu untuk menghitung tawaran.",
  },
  offer: {
    judul: "Tawaran untukmu",
    sub: "Baca dulu. Setuju hanya kalau cocok.",
  },
  confirm: {
    judul: "Menunggu pembeli",
    sub: "Pembelimu perlu membenarkan fakturnya.",
  },
  expired: { judul: "Waktunya habis", sub: "Kamu bisa mengajukan lagi." },
  waiting: {
    judul: "Mencari pendana",
    sub: "Dana dikumpulkan dari beberapa pendana.",
  },
  repaying: {
    judul: "Rak cicilan",
    sub: "Bayar tiap minggu, sekat demi sekat.",
  },
  defaulted: {
    judul: "Cicilan telat",
    sub: "Bayar secepatnya supaya dendanya berhenti bertambah.",
  },
  repaid: { judul: "Lunas", sub: "Semua cicilan sudah dibayar." },
  rejected: { judul: "Belum bisa sekarang", sub: "Alasannya ada di bawah." },
};

type IdentityStatus = "pending" | "verified" | "failed";

/** Skipping the reminder step lasts for this browser tab. */
const LEWATI_TG = "lokartha.lewati-pengingat";

function Borrowing() {
  const { getAccessToken } = usePrivy();
  const { overview, wallet, error, busy, run, call } = useOverview();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [connect, setConnect] = useState(false);
  const [identity, setIdentity] = useState<IdentityStatus | null>(null);
  const [demoTools, setDemoTools] = useState(false);
  const [chosen, setChosen] = useState<DirectLoan["product"] | null>(null);
  const [bankStep, setBankStep] = useState<"pick" | "reading" | null>(null);
  /** What the mock bank sent the browser back with, until it is used. */
  const [bankCode, setBankCode] = useState<string | null>(null);
  /** Telegram reminders: undefined while loading, null when not offered. */
  const [telegram, setTelegram] = useState<TelegramStatus | null | undefined>(
    undefined,
  );
  const [lewatiTg, setLewatiTg] = useState(false);
  useEffect(() => {
    setLewatiTg(window.sessionStorage.getItem(LEWATI_TG) === "1");
  }, []);

  const loadIdentity = useCallback(
    () =>
      call<{ status: IdentityStatus }>("/identity")
        .then((value) => setIdentity(value.status))
        .catch(() => setIdentity("pending")),
    [call],
  );

  useEffect(() => {
    loadIdentity();
    call<TelegramStatus>("/me/telegram")
      .then(setTelegram)
      .catch(() => setTelegram(null));
    call<LendingParams>("/lending/params")
      .then((params) => {
        setConnect(params.integrations.reclaim.bank);
        setDemoTools(params.demoTools);
      })
      .catch(() => {});
  }, [call, loadIdentity]);

  const verifyingId = overview?.borrowing.find(
    (loan) => loan.status === "verifying",
  )?.id;

  const confirmingId = overview?.borrowing.find(
    (loan) => loan.status === "confirming",
  )?.id;
  const [buyerLink, setBuyerLink] = useState("");
  useEffect(() => {
    setBuyerLink("");
    if (!confirmingId) return;
    call<{ path: string }>(`/direct-loans/${confirmingId}/buyer-link`)
      .then(({ path }) => setBuyerLink(`${window.location.origin}${path}`))
      .catch(() => {});
  }, [confirmingId, call]);

  // Back from the mock bank: keep the code, and take it out of the address bar.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("bank_code");
    if (!code) return;
    setBankCode(code);
    window.history.replaceState({}, "", "/apply");
  }, []);

  // Once the request is loaded, collect what the bank allowed and score it.
  useEffect(() => {
    if (!bankCode || !verifyingId) return;
    setBankCode(null);
    setBankStep("reading");
    run("bank-data", async () => {
      const token = await getAccessToken();
      if (!token) throw new ApiError(401, "UNAUTHENTICATED");
      const proofs = await demoProof(token, {
        directLoanId: verifyingId,
        code: bankCode,
      });
      await call(`/direct-loans/${verifyingId}/demo/proof`, {
        // The bank can only be reached after agreeing on the bank list.
        body: { ...proofs, dataConsent: true },
      });
    }).finally(() => setBankStep(null));
  }, [bankCode, verifyingId, run, call, getAccessToken]);

  // Back from the KTP check: the result arrives by callback a moment later.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("kyc") !== "done") {
      return;
    }
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (tries >= 15) window.clearInterval(timer);
      call<{ status: IdentityStatus }>("/identity")
        .then((value) => {
          setIdentity(value.status);
          if (value.status !== "pending") {
            window.clearInterval(timer);
            window.history.replaceState({}, "", "/apply");
          }
        })
        .catch(() => {});
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [call]);

  if (!overview) {
    return (
      <Layar peran="peminjam" judul="Rak">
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

  const current = borrowerStage(overview.borrowing, dismissed);
  const topUp = () =>
    document.getElementById("saldo")?.scrollIntoView({ behavior: "smooth" });
  const startOver = (loanId: string) => {
    setDismissed(loanId);
    setChosen(null);
  };
  // Nothing asked yet: show what is left to get ready (design Peminjam-Baru).
  const pertama = overview.borrowing.length === 0;
  const pengingat = telegram?.available ? telegram.linked : null;
  const mulai =
    pertama && identity !== null ? (
      <MulaiLangkah identitas={identity} pengingat={pengingat} />
    ) : null;
  let screen: React.ReactNode;
  switch (current.stage) {
    case "apply":
      if (identity === null) {
        screen = <Loading label="Memuat…" />;
      } else if (identity !== "verified") {
        screen = (
          <IdentityCard
            status={identity}
            busy={busy}
            onStart={() =>
              run("identity", async () => {
                const here = window.location.origin;
                const session = await call<{ url: string }>(
                  "/identity/session",
                  {
                    // A local http address cannot receive the provider's redirect.
                    body: here.startsWith("https://")
                      ? { returnUrl: `${here}/apply?kyc=done` }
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
        );
      } else if (
        chosen === null &&
        pertama &&
        telegram?.available &&
        !telegram.linked &&
        !lewatiTg
      ) {
        screen = (
          <TelegramPanel
            onStatus={setTelegram}
            onLewati={() => {
              window.sessionStorage.setItem(LEWATI_TG, "1");
              setLewatiTg(true);
            }}
          />
        );
      } else if (chosen === null) {
        screen = (
          <ChooseProduct
            onLoan={() => setChosen("cashflow")}
            // Only demo mode can check an invoice so far.
            {...(demoTools ? { onInvoice: () => setChosen("invoice") } : {})}
          />
        );
      } else {
        const send = (body: object) =>
          run("apply", async () => {
            await call("/direct-loans", { body });
          });
        screen = (
          <>
            {chosen === "invoice" ? (
              <InvoiceApplyForm busy={busy} onSubmit={send} />
            ) : (
              <ApplyForm busy={busy} onSubmit={send} />
            )}
            <button
              type="button"
              className="link"
              onClick={() => setChosen(null)}
            >
              Pilih yang lain
            </button>
          </>
        );
      }
      break;
    case "verify": {
      const id = current.loan.id;
      const invoice = current.loan.product === "invoice";
      screen =
        bankStep === "reading" ? (
          <ScoringCard invoice={invoice} />
        ) : bankStep === "pick" ? (
          <BankPicker
            product={current.loan.product}
            demo={demoTools}
            connect={connect && !invoice}
            busy={busy}
            onSimulate={(bank) =>
              window.location.assign(
                bankConnectPath({
                  bank,
                  product: current.loan.product,
                  origin: window.location.origin,
                }),
              )
            }
            onConnect={() =>
              run("connect", async () => {
                const session = await call<{ requestUrl: string }>(
                  `/direct-loans/${id}/reclaim`,
                  { body: { dataConsent: true } },
                );
                window.location.assign(session.requestUrl);
              })
            }
            onBack={() => setBankStep(null)}
          />
        ) : (
          <VerifyCard
            loan={current.loan}
            available={demoTools || (connect && !invoice)}
            connect={connect && !invoice}
            busy={busy}
            onPickBank={() => setBankStep("pick")}
            onRefresh={() => run("refresh", async () => {})}
            onCancel={() =>
              run("cancel", async () => {
                await call(`/direct-loans/${id}/cancel`, { body: {} });
                setChosen(null);
                setBankStep(null);
              })
            }
          />
        );
      break;
    }
    case "offer": {
      const id = current.loan.id;
      screen = (
        <OfferCard
          loan={current.loan}
          busy={busy}
          onAccept={() =>
            run("accept", async () => {
              await call(`/direct-loans/${id}/accept`, {
                body: { accept: true },
              });
            })
          }
          onDecline={() =>
            run("cancel", async () => {
              await call(`/direct-loans/${id}/cancel`, { body: {} });
              setChosen(null);
              setBankStep(null);
            })
          }
        />
      );
      break;
    }
    case "confirm": {
      const id = current.loan.id;
      screen = (
        <BuyerWaitCard
          loan={current.loan}
          link={buyerLink}
          busy={busy}
          onCopy={() => navigator.clipboard.writeText(buyerLink)}
          onRefresh={() => run("refresh", async () => {})}
          onCancel={() =>
            run("cancel", async () => {
              await call(`/direct-loans/${id}/cancel`, { body: {} });
              setChosen(null);
            })
          }
        />
      );
      break;
    }
    case "expired":
      screen = (
        <ExpiredCard
          loan={current.loan}
          onNew={() => startOver(current.loan.id)}
        />
      );
      break;
    case "waiting":
      screen = (
        <WaitingCard
          loan={current.loan}
          busy={busy}
          onCancel={() =>
            run("cancel", async () => {
              await call(`/direct-loans/${current.loan.id}/cancel`, {
                body: {},
              });
              setChosen(null);
            })
          }
        />
      );
      break;
    case "repaying":
      screen = (
        <RepayingCard
          loan={current.loan}
          busy={busy}
          run={run}
          balance={wallet?.balance ?? null}
          onTopUp={topUp}
        />
      );
      break;
    case "defaulted":
      screen = (
        <DefaultedCard
          loan={current.loan}
          busy={busy}
          run={run}
          balance={wallet?.balance ?? null}
          onTopUp={topUp}
        />
      );
      break;
    case "repaid":
      screen = (
        <RepaidCard
          loan={current.loan}
          onNew={() => startOver(current.loan.id)}
        />
      );
      break;
    case "rejected":
      screen = (
        <RejectedCard
          loan={current.loan}
          onNew={() => startOver(current.loan.id)}
        />
      );
      break;
  }

  const kepala =
    current.stage === "apply" && pertama && identity !== "verified"
      ? {
          judul: "Selamat datang",
          sub: "Beberapa langkah lagi sebelum pinjaman pertama.",
        }
      : JUDUL[current.stage];
  return (
    <Layar peran="peminjam" judul={kepala.judul} sub={kepala.sub}>
      <div className="borrower">
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : null}
        {"loan" in current ? (
          <JourneyBar product={current.loan.product} stage={current.stage} />
        ) : null}
        {current.stage === "apply" && chosen === null ? mulai : null}
        {bankStep === "reading" && current.stage !== "verify" ? (
          <ScoringCard invoice={chosen === "invoice"} />
        ) : (
          screen
        )}
        {current.stage === "apply" ? (
          <RakSelesai loans={overview.borrowing} />
        ) : null}
        {"loan" in current && current.loan.status === "active" ? (
          <p>
            <Link href="/akun">Atur pengingat Telegram</Link>
          </p>
        ) : null}
        {showWallet(wallet, current.stage) ? (
          <WalletPanel
            wallet={wallet}
            busy={busy}
            run={run}
            demoTools={demoTools}
          />
        ) : null}
      </div>
    </Layar>
  );
}
