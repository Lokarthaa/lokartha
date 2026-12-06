"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { ApiError } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { Loading } from "../loading";
import { type Metrics, MetricsView } from "./metrics-view";
import { SignIn } from "./sign-in";

/** For the accounts listed in `ADMIN_PRIVY_DIDS`. */
export function DirectMetrics() {
  const t = useT();
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label={t("Menyiapkan…", "Getting ready…")} />;
  if (!authenticated) return <SignIn side="lender" />;
  return <Loaded />;
}

function Loaded() {
  const t = useT();
  const call = useApi();
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    call<Metrics>("/direct-metrics")
      .then(setMetrics)
      .catch((cause) =>
        setError(
          cause instanceof ApiError && cause.status === 404
            ? t(
                "Halaman ini hanya untuk akun admin.",
                "This page is for admin accounts only.",
              )
            : t(
                "Data belum bisa dimuat. Coba lagi.",
                "Couldn't load the data. Try again.",
              ),
        ),
      );
  }, [call, t]);

  if (metrics) return <MetricsView metrics={metrics} />;
  return error ? (
    <p className="notice error" role="alert">
      {error}
    </p>
  ) : (
    <Loading label={t("Memuat…", "Loading…")} />
  );
}
