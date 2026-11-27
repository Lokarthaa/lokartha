"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { ApiError, demoProof, type LendingParams } from "@/lib/api";
import { borrowerStage, showWallet } from "@/lib/direct";
import { Loading } from "../loading";
import {
  ApplyForm,
  ChooseProduct,
  DefaultedCard,
  DemoBankCard,
  IdentityCard,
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
  const [choseLoan, setChoseLoan] = useState(false);
  const [demoStep, setDemoStep] = useState<"confirm" | "reading" | null>(null);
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
    setChoseLoan(false);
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
      } else if (!choseLoan) {
        screen = <ChooseProduct onLoan={() => setChoseLoan(true)} />;
      } else {
        screen = (
          <ApplyForm
            busy={busy}
            onSubmit={(body) =>
              run("apply", async () => {
                await call("/direct-loans", { body });
              })
            }
          />
        );
      }
      break;
    case "verify": {
      const id = current.loan.id;
      const readSample = async () => {
        setDemoStep("reading");
        await run("demo-proof", async () => {
          const token = await getAccessToken();
          if (!token) throw new ApiError(401, "UNAUTHENTICATED");
          const proof = await demoProof(token, {
            directLoanId: id,
            service: "bank",
            persona: demoPersona,
          });
          await call(`/direct-loans/${id}/demo/proof`, { body: { proof } });
        });
        // On success the page has already moved on to the result.
        setDemoStep(null);
      };
      screen =
        demoStep === "reading" ? (
          <ScoringCard />
        ) : demoStep === "confirm" ? (
          <DemoBankCard
            persona={demoPersona}
            onPersona={setDemoPersona}
            busy={busy}
            onRead={readSample}
            onBack={() => setDemoStep(null)}
          />
        ) : (
          <VerifyCard
            loan={current.loan}
            connect={connect}
            demo={demoTools}
            busy={busy}
            onConnect={() =>
              run("connect", async () => {
                const session = await call<{ requestUrl: string }>(
                  `/direct-loans/${id}/reclaim`,
                  { body: {} },
                );
                window.location.assign(session.requestUrl);
              })
            }
            onDemo={() => setDemoStep("confirm")}
            onRefresh={() => run("refresh", async () => {})}
            onCancel={() =>
              run("cancel", async () => {
                await call(`/direct-loans/${id}/cancel`, { body: {} });
                setChoseLoan(false);
                setDemoStep(null);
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
              setChoseLoan(false);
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
      {demoStep === "reading" && current.stage !== "verify" ? (
        <ScoringCard />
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
