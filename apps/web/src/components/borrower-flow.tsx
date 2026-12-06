"use client";

import { PERSONA_IDS, type PersonaId } from "@lokartha/shared";
import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import type {
  ApplicationView,
  ConsentView,
  FinancingView,
  KoperasiSummary,
  LendingParams,
  Me,
} from "@/lib/api";
import { borrowerScreen, grantConsents, missingConsents } from "@/lib/borrower";
import { borrowerErrorMessage } from "@/lib/borrower-copy";
import { useApi } from "@/lib/use-api";
import { ChooseLoanScreen } from "./borrower/choose-loan";
import { ConsentScreen } from "./borrower/consent";
import { IdentityScreen } from "./borrower/identity";
import { IncomeScreen } from "./borrower/income";
import { LoanScreen } from "./borrower/loan-status";
import { MembershipScreen } from "./borrower/membership";
import { MyData } from "./borrower/my-data";
import type { Run } from "./borrower/run";
import { SignInScreen } from "./borrower/sign-in";
import { Loading } from "./loading";

const PERSONA_KEY = "lokartha.persona";

interface Loaded {
  params: LendingParams;
  koperasi: KoperasiSummary[];
  borrower: Me["memberships"][number] | undefined;
  pending: Me["memberships"][number] | undefined;
  kycStatus?: string;
  consents: ConsentView[];
  application: ApplicationView | undefined;
  financing: FinancingView | null;
}

export function BorrowerFlow() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignInScreen />;
  return <BorrowerJourney />;
}

/** Loads what the borrower has done so far and shows the one next thing. */
function BorrowerJourney() {
  const call = useApi();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [persona, setPersona] = useState<PersonaId>(PERSONA_IDS[0]);
  /** A finished loan the borrower moved on from, to ask for another one. */
  const [dismissedLoan, setDismissedLoan] = useState<string | null>(null);

  useEffect(() => {
    const stored = window.localStorage.getItem(PERSONA_KEY);
    if (stored && (PERSONA_IDS as readonly string[]).includes(stored)) {
      setPersona(stored as PersonaId);
    }
  }, []);

  const refresh = useCallback(async () => {
    const [me, params] = await Promise.all([
      call<Me>("/me"),
      call<LendingParams>("/lending/params"),
    ]);
    const { koperasi } = await call<{ koperasi: KoperasiSummary[] }>(
      "/koperasi",
    );
    const borrower = me.memberships.find(
      (row) => row.role === "borrower" && row.status === "active",
    );
    const pending = me.memberships.find(
      (row) => row.role === "borrower" && row.status === "pending",
    );
    let kycStatus: string | undefined;
    let consents: ConsentView[] = [];
    let application: ApplicationView | undefined;
    let financing: FinancingView | null = null;
    if (borrower) {
      kycStatus = (
        await call<{ status: string }>(`/kyc?koperasiId=${borrower.koperasiId}`)
      ).status;
      consents = (await call<ConsentView[]>("/consents")).filter(
        (consent) =>
          consent.revokedAt === null &&
          consent.koperasiId === borrower.koperasiId,
      );
      application = (await call<ApplicationView[]>("/applications")).find(
        (row) => row.koperasiId === borrower.koperasiId,
      );
      if (application) {
        financing = await call<FinancingView>(
          `/applications/${application.id}/financing`,
        );
      }
    }
    setData({
      params,
      koperasi,
      borrower,
      pending,
      kycStatus,
      consents,
      application,
      financing,
    });
  }, [call]);

  useEffect(() => {
    refresh().catch((cause) => setError(borrowerErrorMessage(cause)));
  }, [refresh]);

  const run = useCallback<Run>(
    async (label, action) => {
      setBusy(label);
      setError(null);
      try {
        await action();
        await refresh();
      } catch (cause) {
        setError(borrowerErrorMessage(cause));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  if (error && !data) {
    return (
      <p className="notice error" role="alert">
        {error}
      </p>
    );
  }
  if (!data) return <Loading label="Memuat…" lines={4} />;

  const { borrower, pending, params, application, financing } = data;
  const integrations = params.integrations;
  const loan = financing?.loan ?? null;
  const granted = data.consents.map((consent) => consent.kind);
  const screen = borrowerScreen({
    isMember: borrower !== undefined,
    kycStatus: data.kycStatus,
    consents: granted,
    hasApplication: application !== undefined,
    loanStatus: loan?.status ?? null,
    startingNew: loan !== null && loan.id === dismissedLoan,
  });
  const koperasiName = (id: string | undefined, fallback: string) =>
    data.koperasi.find((row) => row.id === id)?.name ?? fallback;
  const reload = () => run("refresh", async () => {});

  function task() {
    if (screen === "status" && loan) {
      return (
        <LoanScreen
          key={loan.id}
          loan={loan}
          koperasiId={loan.koperasiId}
          xendit={integrations.xendit}
          demoTools={params.demoTools}
          payoutBanks={params.payoutBanks}
          busy={busy}
          run={run}
          onNew={() => setDismissedLoan(loan.id)}
        />
      );
    }
    if (screen === "membership" || !borrower) {
      return (
        <MembershipScreen
          koperasi={data?.koperasi ?? []}
          pending={
            pending
              ? koperasiName(pending.koperasiId, pending.koperasiSlug)
              : undefined
          }
          busy={busy}
          onRefresh={reload}
          onSubmit={(body) =>
            run("membership", async () => {
              await call("/memberships", { body });
            })
          }
        />
      );
    }
    const koperasiId = borrower.koperasiId;
    if (screen === "identity") {
      return (
        <IdentityScreen
          status={data?.kycStatus}
          didit={integrations.didit}
          persona={persona}
          onPersona={(value) => {
            setPersona(value);
            window.localStorage.setItem(PERSONA_KEY, value);
          }}
          busy={busy}
          onRefresh={reload}
          onDidit={() =>
            run("didit", async () => {
              const session = await call<{ url: string }>(
                "/kyc/didit/session",
                { body: { koperasiId } },
              );
              window.location.href = session.url;
            })
          }
          onDemo={() =>
            run("kyc", async () => {
              const form = new FormData();
              form.append("fixtureId", persona);
              form.append("koperasiId", koperasiId);
              form.append(
                "ktp",
                new File([await swatch("#b9d4c6")], "ktp.png", {
                  type: "image/png",
                }),
              );
              form.append(
                "selfie",
                new File([await swatch("#d6c6b9")], "selfie.png", {
                  type: "image/png",
                }),
              );
              await call("/kyc", { form });
            })
          }
        />
      );
    }
    if (screen === "consent") {
      return (
        <ConsentScreen
          missing={missingConsents(granted)}
          busy={busy}
          onAgree={(kinds) =>
            run("consent", () => grantConsents(call, koperasiId, kinds))
          }
        />
      );
    }
    if (screen === "income" && application) {
      return (
        <IncomeScreen
          key={application.id}
          application={application}
          invoice={financing?.invoice ?? null}
          persona={persona}
          reclaim={integrations.reclaim}
          sites={params.sourceSites}
          busy={busy}
          run={run}
        />
      );
    }
    return (
      <ChooseLoanScreen
        busy={busy}
        onSubmit={(body) =>
          run("application", async () => {
            await call("/applications", { body: { ...body, koperasiId } });
          })
        }
      />
    );
  }

  return (
    <div className="borrower">
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      {task()}
      {borrower ? (
        <MyData
          koperasiName={koperasiName(
            borrower.koperasiId,
            borrower.koperasiSlug,
          )}
          koperasiId={borrower.koperasiId}
          payoutBanks={params.payoutBanks}
          // While money waits for the account, the loan screen asks for it.
          showPayout={
            integrations.xendit &&
            !(screen === "status" && loan?.status === "awaiting_funding")
          }
          consents={data.consents}
          busy={busy}
          run={run}
        />
      ) : null}
    </div>
  );
}

/** A plain coloured image standing in for a photo in demo mode. */
async function swatch(color: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("canvas tidak tersedia");
  context.fillStyle = color;
  context.fillRect(0, 0, 64, 64);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!blob) throw new Error("gagal membuat gambar");
  return blob;
}
