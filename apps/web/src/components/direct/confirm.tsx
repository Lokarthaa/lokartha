"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import { borrowerErrorMessage } from "@/lib/borrower-copy";
import { useApi } from "@/lib/use-api";
import { Loading } from "../loading";
import { type BuyerInvoice, InvoiceConfirmView } from "./confirm-screens";
import { SignIn } from "./sign-in";

/** How often the page checks for the payment. */
const POLL_MS = 8_000;

export function BuyerConfirm({
  loanId,
  token,
}: {
  loanId: string;
  token: string;
}) {
  const t = useT();
  const { ready, authenticated } = usePrivy();
  if (ready && !authenticated) return <SignIn side="buyer" />;
  return ready ? (
    <Confirming loanId={loanId} token={token} />
  ) : (
    <Layar
      peran="umum"
      menu={false}
      judul={t("Konfirmasi faktur", "Confirm invoice")}
      hias="pesawat"
    >
      <Loading label={t("Menyiapkan…", "Getting ready…")} />
    </Layar>
  );
}

function Confirming({ loanId, token }: { loanId: string; token: string }) {
  const t = useT();
  const call = useApi();
  const [invoice, setInvoice] = useState<BuyerInvoice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const path = `/buyer-invoices/${encodeURIComponent(loanId)}`;

  const load = useCallback(
    async () =>
      setInvoice(
        await call<BuyerInvoice>(`${path}?token=${encodeURIComponent(token)}`),
      ),
    [call, path, token],
  );

  useEffect(() => {
    load().catch((cause) => setError(borrowerErrorMessage(cause)));
    const timer = window.setInterval(() => {
      if (!document.hidden) load().catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  async function act(label: string, action: () => Promise<unknown>) {
    setBusy(label);
    setError(null);
    try {
      await action();
      await load();
    } catch (cause) {
      setError(borrowerErrorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  const salah = error ? (
    <p className="notice error" role="alert">
      {error}
    </p>
  ) : null;
  return invoice ? (
    <InvoiceConfirmView
      atas={salah}
      invoice={invoice}
      busy={busy}
      onAnswer={(agree) =>
        act("answer", () => call(`${path}/answer`, { body: { token, agree } }))
      }
      onPay={(bank) =>
        act("pay", () => call(`${path}/pay`, { body: { token, bank } }))
      }
      onSimulate={() =>
        act("simulate", () => call(`${path}/simulate`, { body: { token } }))
      }
    />
  ) : (
    <Layar
      peran="umum"
      menu={false}
      judul={t("Konfirmasi faktur", "Confirm invoice")}
      hias="pesawat"
    >
      {salah ?? <Loading label={t("Memuat…", "Loading…")} />}
    </Layar>
  );
}
