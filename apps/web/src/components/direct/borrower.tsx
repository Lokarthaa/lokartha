"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { ApiError, demoProof, type LendingParams } from "@/lib/api";
import {
  borrowerStage,
  type DirectLoan,
  INVOICE_SHOP,
  showWallet,
} from "@/lib/direct";
import { Loading } from "../loading";
import {
  ApplyForm,
  BankPicker,
  ChooseProduct,
  DefaultedCard,
  DemoBankCard,
  DemoInvoiceCard,
  IdentityCard,
  InvoiceApplyForm,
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

type IdentityStatus = "pending" | "verified" | "failed";

function Borrowing() {
  const { getAccessToken } = usePrivy();
  const { overview, wallet, error, busy, run, call } = useOverview();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [connect, setConnect] = useState(false);
  const [identity, setIdentity] = useState<IdentityStatus | null>(null);
  const [demoTools, setDemoTools] = useState(false);
  const [chosen, setChosen] = useState<DirectLoan["product"] | null>(null);
  const [demoInvoice, setDemoInvoice] = useState<string>("faktur_lancar");
  const [bankStep, setBankStep] = useState<
    "pick" | "confirm" | "reading" | null
  >(null);
  const [simulatedBank, setSimulatedBank] = useState("");
  /** The request that waited for proof in this visit; its score is shown once. */
  const [unreadScore, setUnreadScore] = useState<string | null>(null);
  const [demoPersona, setDemoPersona] = useState("warung_qris_lancar");

  const loadIdentity = useCallback(
    () =>
      call<{ status: IdentityStatus }>("/identity")
        .then((value) => setIdentity(value.status))
        .catch(() => setIdentity("pending")),
    [call],
  );

  useEffect(() => {
    loadIdentity();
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
  useEffect(() => {
    if (verifyingId) setUnreadScore(verifyingId);
  }, [verifyingId]);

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
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label="Memuat…" />
    );
  }

  const current = borrowerStage(overview.borrowing, dismissed, unreadScore);
  const topUp = () =>
    document.getElementById("saldo")?.scrollIntoView({ behavior: "smooth" });
  const startOver = (loanId: string) => {
    setDismissed(loanId);
    setChosen(null);
  };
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
      const readSample = async () => {
        setBankStep("reading");
        await run("demo-proof", async () => {
          const token = await getAccessToken();
          if (!token) throw new ApiError(401, "UNAUTHENTICATED");
          const sample = (service: "bank" | "ideb" | "invoice") =>
            demoProof(token, {
              directLoanId: id,
              service,
              persona: invoice ? INVOICE_SHOP : demoPersona,
              ...(service === "invoice" ? { sample: demoInvoice } : {}),
            });
          // Everything the score reads is checked together.
          const [proof, creditProof, invoiceProof] = await Promise.all([
            sample("bank"),
            sample("ideb"),
            invoice ? sample("invoice") : undefined,
          ]);
          await call(`/direct-loans/${id}/demo/proof`, {
            body: { proof, creditProof, invoiceProof },
          });
        });
        // On success the page has already moved on to the result.
        setBankStep(null);
      };
      screen =
        bankStep === "reading" ? (
          <ScoringCard invoice={invoice} />
        ) : bankStep === "confirm" && invoice ? (
          <DemoInvoiceCard
            bank={simulatedBank}
            sample={demoInvoice}
            onSample={setDemoInvoice}
            busy={busy}
            onRead={readSample}
            onBack={() => setBankStep("pick")}
          />
        ) : bankStep === "confirm" ? (
          <DemoBankCard
            bank={simulatedBank}
            persona={demoPersona}
            onPersona={setDemoPersona}
            busy={busy}
            onRead={readSample}
            onBack={() => setBankStep("pick")}
          />
        ) : bankStep === "pick" ? (
          <BankPicker
            demo={demoTools}
            connect={connect && !invoice}
            busy={busy}
            onSimulate={(bank) => {
              setSimulatedBank(bank);
              setBankStep("confirm");
            }}
            onConnect={() =>
              run("connect", async () => {
                const session = await call<{ requestUrl: string }>(
                  `/direct-loans/${id}/reclaim`,
                  { body: {} },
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
    case "result":
      screen = (
        <ScoreResultCard
          loan={current.loan}
          onDone={() => setUnreadScore(null)}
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

  return (
    <div className="borrower">
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      {bankStep === "reading" && current.stage !== "verify" ? (
        <ScoringCard invoice={chosen === "invoice"} />
      ) : (
        screen
      )}
      {showWallet(wallet, current.stage) ? (
        <WalletPanel
          wallet={wallet}
          busy={busy}
          run={run}
          demoTools={demoTools}
        />
      ) : null}
    </div>
  );
}
