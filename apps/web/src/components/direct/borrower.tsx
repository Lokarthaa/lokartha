"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { ApiError, demoProof, type LendingParams } from "@/lib/api";
import { borrowerStage, type DirectLoan } from "@/lib/direct";
import type { WalletView } from "@/lib/wallet";
import { Loading } from "../loading";
import {
  ApplyForm,
  BankPicker,
  ChooseProduct,
  DefaultedCard,
  DemoBankCard,
  IdentityCard,
  InvoiceSoon,
  RejectedCard,
  RepaidCard,
  RepayingCard,
  ScoreResultCard,
  ScoringCard,
  VerifyCard,
  WaitingCard,
} from "./borrower-screens";
import { SignIn } from "./sign-in";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** Level 1, the business side: identity, ask, wait for lenders, repay. */
export function DirectBorrower() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="borrower" />;
  return <Borrowing />;
}

function Borrowing() {
  const { getAccessToken } = usePrivy();
  const { overview, error, busy, run, call } = useOverview();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [connect, setConnect] = useState(false);
  const [identity, setIdentity] = useState<
    "pending" | "verified" | "failed" | null
  >(null);
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [demoTools, setDemoTools] = useState(false);
  const [product, setProduct] = useState<"loan" | "invoice" | null>(null);
  const [pickingBank, setPickingBank] = useState(false);
  const [demoStep, setDemoStep] = useState<
    "confirm" | "reading" | "done" | null
  >(null);
  const [scoredLoan, setScoredLoan] = useState<DirectLoan | null>(null);
  const [demoPersona, setDemoPersona] = useState("warung_qris_lancar");

  const loadIdentity = useCallback(
    () =>
      call<{ status: "pending" | "verified" | "failed" }>("/identity")
        .then((value) => setIdentity(value.status))
        .catch(() => setIdentity("pending")),
    [call],
  );
  const loadWallet = useCallback(
    () =>
      call<WalletView>("/wallet")
        .then(setWallet)
        .catch(() => setWallet(null)),
    [call],
  );

  useEffect(() => {
    loadIdentity();
    loadWallet();
    call<LendingParams>("/lending/params")
      .then((params) => {
        setConnect(params.integrations.reclaim.bank);
        setDemoTools(params.demoTools);
      })
      .catch(() => {});
    // The wallet panel adds itself after each action.
  }, [call, loadIdentity, loadWallet]);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("kyc") !== "done") {
      return;
    }
    let tries = 0;
    let stopped = false;
    const check = async () => {
      tries += 1;
      try {
        const value = await call<{
          status: "pending" | "verified" | "failed";
        }>("/identity");
        setIdentity(value.status);
        if (value.status === "verified") {
          stopped = true;
          window.history.replaceState({}, "", "/apply");
          await loadWallet();
        }
      } catch {
        // The next tick retries.
      }
    };
    check();
    const timer = window.setInterval(() => {
      if (stopped || tries >= 15) {
        window.clearInterval(timer);
        return;
      }
      check();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [call, loadWallet]);

  if (!overview) {
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label="Memuat…" />
    );
  }

  const current = borrowerStage(overview.borrowing, dismissed);
  const topUp = () =>
    document.getElementById("saldo")?.scrollIntoView({ behavior: "smooth" });
  const walletRun: typeof run = async (label, action) => {
    await run(label, action);
    await loadWallet();
  };
  let screen: React.ReactNode;
  switch (current.stage) {
    case "apply":
      screen =
        identity !== "verified" ? (
          <IdentityCard
            status={identity ?? "pending"}
            busy={busy}
            onStart={() =>
              run("identity", async () => {
                const session = await call<{ url: string }>(
                  "/identity/session",
                  {
                    body: {},
                  },
                );
                window.open(session.url, "_blank", "noopener");
              })
            }
            onRefresh={() =>
              run("refresh-identity", async () => {
                await call("/identity").then((value) =>
                  setIdentity(
                    (value as { status: "pending" | "verified" | "failed" })
                      .status,
                  ),
                );
                await loadWallet();
              })
            }
          />
        ) : product === null ? (
          <ChooseProduct
            onLoan={() => setProduct("loan")}
            onInvoice={() => setProduct("invoice")}
          />
        ) : product === "invoice" ? (
          <InvoiceSoon onBack={() => setProduct(null)} />
        ) : (
          <ApplyForm
            busy={busy}
            onSubmit={(body) =>
              run("apply", async () => {
                await call("/direct-loans", { body });
              })
            }
          />
        );
      break;
    case "verify": {
      const id = current.loan.id;
      const openBank = () =>
        run("connect", async () => {
          const session = await call<{ requestUrl: string }>(
            `/direct-loans/${id}/reclaim`,
            { body: {} },
          );
          window.open(session.requestUrl, "_blank", "noopener");
        });
      const beginDemo = () => {
        setPickingBank(false);
        setDemoStep("confirm");
      };
      const startDemoProof = () =>
        (async () => {
          let ok = false;
          setDemoStep("reading");
          await run("demo-proof", async () => {
            const token = await getAccessToken();
            if (!token) throw new ApiError(401, "UNAUTHENTICATED");
            const proof = await demoProof(token, {
              directLoanId: id,
              service: "bank",
              persona: "warung_qris_lancar",
            });
            const scored = await call<DirectLoan>(
              `/direct-loans/${id}/demo/proof`,
              { body: { proof } },
            );
            ok = true;
            setScoredLoan(scored);
            setDemoStep(scored.status === "open" ? "done" : null);
          });
          if (!ok) setDemoStep(null);
        })();
      screen =
        demoStep === "confirm" ? (
          <DemoBankCard
            persona={demoPersona}
            onPersona={setDemoPersona}
            busy={busy}
            onRead={startDemoProof}
            onBack={() => setDemoStep(null)}
          />
        ) : demoStep === "reading" ? (
          <ScoringCard />
        ) : demoStep === "done" && scoredLoan ? (
          <ScoreResultCard loan={scoredLoan} onDone={() => setDemoStep(null)} />
        ) : pickingBank ? (
          <BankPicker
            connect={connect}
            demo={demoTools}
            busy={busy}
            onConnect={openBank}
            onDemo={beginDemo}
            onBack={() => setPickingBank(false)}
          />
        ) : (
          <VerifyCard
            loan={current.loan}
            connect={connect}
            demo={demoTools}
            busy={busy}
            onConnect={() => setPickingBank(true)}
            onDemo={beginDemo}
            onRefresh={() => run("refresh", async () => {})}
            onCancel={() =>
              run("cancel", async () => {
                await call(`/direct-loans/${id}/cancel`, { body: {} });
                setProduct(null);
                setPickingBank(false);
                setDemoStep(null);
              })
            }
          />
        );
      break;
    }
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
              setProduct(null);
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
          run={walletRun}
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
          run={walletRun}
          balance={wallet?.balance ?? null}
          onTopUp={topUp}
        />
      );
      break;
    case "repaid":
      screen = (
        <RepaidCard
          loan={current.loan}
          onNew={() => {
            setDismissed(current.loan.id);
            setProduct(null);
          }}
        />
      );
      break;
    case "rejected":
      screen = (
        <RejectedCard
          loan={current.loan}
          onNew={() => {
            setDismissed(current.loan.id);
            setProduct(null);
          }}
        />
      );
      break;
  }

  return (
    <div className="borrower">
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      {screen}
      <WalletPanel wallet={wallet} busy={busy} run={walletRun} />
    </div>
  );
}
