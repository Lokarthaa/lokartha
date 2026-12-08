"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { bahasaAktif } from "@/lib/bahasa";
import { borrowerErrorMessage } from "@/lib/borrower-copy";
import type { DirectOverview } from "@/lib/direct";
import { kabarBaru, umumkan } from "@/lib/kabar-kilat";
import { bacaTerakhir, tulisTerakhir } from "@/lib/terakhir";
import { tokenCepat } from "@/lib/token-cepat";
import { useApi } from "@/lib/use-api";
import type { WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";

/** How often a waiting page checks for news, such as a lender stepping in. */
const POLL_MS = 5_000;

/**
 * Loads the loans and the saldo, reloads after each action, and keeps checking
 * while the tab is visible and nothing is in progress, so a paid top-up or a new
 * share shows up by itself. It opens with the last answer this tab saw, so
 * moving between pages or reloading shows it at once and refreshes it behind.
 */
export function useOverview() {
  const call = useApi();
  // Before Privy loads, the kept token says whose page this is.
  const akun = usePrivy().user?.id ?? tokenCepat(Date.now())?.sub ?? "";
  const tadi = bacaTerakhir(akun);
  const [overview, setOverviewMentah] = useState<DirectOverview | null>(
    () => tadi?.overview ?? null,
  );
  const [wallet, setWalletMentah] = useState<WalletView | null>(
    () => tadi?.wallet ?? null,
  );
  const setOverview = useCallback(
    (baru: DirectOverview) => {
      // What changed since the last read (even one before a reload) is told
      // at once: a score out, money from a lender.
      umumkan(
        kabarBaru(bacaTerakhir(akun)?.overview ?? null, baru),
        bahasaAktif(),
      );
      tulisTerakhir({
        akun,
        overview: baru,
        wallet: bacaTerakhir(akun)?.wallet ?? null,
      });
      setOverviewMentah(baru);
    },
    [akun],
  );
  const setWallet = useCallback(
    (baru: WalletView) => {
      const ada = bacaTerakhir(akun);
      if (ada) tulisTerakhir({ ...ada, wallet: baru });
      setWalletMentah(baru);
    },
    [akun],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const load = useCallback(async () => {
    // Both are asked at once; the loans show without waiting for the saldo,
    // and a saldo that cannot be read must not hide them.
    const saldo = call<WalletView>("/wallet").catch(() => null);
    setOverview(await call<DirectOverview>("/direct-loans"));
    const dibaca = await saldo;
    if (dibaca) setWallet(dibaca);
  }, [call, setOverview, setWallet]);

  useEffect(() => {
    load().catch((cause) => setError(borrowerErrorMessage(cause)));
    const check = () => {
      if (busyRef.current !== null || document.hidden) return;
      load().catch(() => {});
    };
    const timer = window.setInterval(check, POLL_MS);
    // Coming back to the tab shows the news at once.
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [load]);

  const run = useCallback<Run>(
    async (label, action) => {
      setBusy(label);
      setError(null);
      try {
        await action();
      } catch (cause) {
        setError(borrowerErrorMessage(cause));
        // Nothing moved: the buttons come back at once, the data refreshes behind.
        setBusy(null);
        load().catch(() => {});
        return;
      }
      try {
        await load();
      } catch {
        // The next check retries.
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  /** Reads the loans and saldo again, e.g. after money moved outside `run`. */
  const reload = useCallback(() => {
    load().catch(() => {});
  }, [load]);

  /** Hides the last error, e.g. when the borrower steps back to another screen. */
  const clearError = useCallback(() => setError(null), []);

  return { overview, wallet, error, busy, run, call, reload, clearError };
}
