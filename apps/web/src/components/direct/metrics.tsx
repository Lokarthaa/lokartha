"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { ApiError } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { Loading } from "../loading";
import { type Metrics, MetricsView } from "./metrics-view";
import { SignIn } from "./sign-in";

/** For the accounts listed in `ADMIN_PRIVY_DIDS`. */
export function DirectMetrics() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="lender" />;
  return <Loaded />;
}

function Loaded() {
  const call = useApi();
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    call<Metrics>("/direct-metrics")
      .then(setMetrics)
      .catch((cause) =>
        setError(
          cause instanceof ApiError && cause.status === 404
            ? "Halaman ini hanya untuk akun admin."
            : "Data belum bisa dimuat. Coba lagi.",
        ),
      );
  }, [call]);

  if (metrics) return <MetricsView metrics={metrics} />;
  return error ? (
    <p className="notice error" role="alert">
      {error}
    </p>
  ) : (
    <Loading label="Memuat…" />
  );
}
