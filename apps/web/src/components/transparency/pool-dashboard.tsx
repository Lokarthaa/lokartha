"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { API_URL } from "@/lib/api";
import { loadFailureMessage, type PublicPools } from "@/lib/transparency";
import { Loading } from "../loading";
import { PoolsView } from "./pool-view";

/** Loads the public figures; no sign-in. */
export function PoolDashboard() {
  const t = useT();
  const [data, setData] = useState<PublicPools | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const response = await fetch(`${API_URL}/public/pools`, {
        cache: "no-store",
      });
      if (!response.ok) {
        setError(loadFailureMessage(response.status));
        return;
      }
      setData((await response.json()) as PublicPools);
    } catch {
      setError(loadFailureMessage(0));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return (
      <>
        <p className="notice error" role="alert">
          {error}
        </p>
        <button type="button" className="button" onClick={() => void load()}>
          {t("Muat ulang", "Reload")}
        </button>
      </>
    );
  }
  return data ? (
    <PoolsView data={data} />
  ) : (
    <Loading label={t("Memuat…", "Loading…")} />
  );
}
