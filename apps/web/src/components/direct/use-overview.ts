"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { borrowerErrorMessage } from "@/lib/borrower-copy";
import type { DirectOverview } from "@/lib/direct";
import { useApi } from "@/lib/use-api";
import type { WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";

/** How often a waiting page checks for news, such as a lender stepping in. */
const POLL_MS = 5_000;

/**
 * Loads the loans and the saldo, reloads after each action, and keeps checking
 * while the tab is visible and nothing is in progress, so a paid top-up or a new
 * share shows up by itself.
 */
/**
 * The last answer, kept while the app is open: moving between Home, Ajukan and
 * the request page shows it at once and refreshes it behind.
 */
let terakhir: {
  /** Whose answer it is: another account never sees it. */
  akun: string;
  overview: DirectOverview;
  wallet: WalletView | null;
} | null = null;

export function useOverview() {
  const call = useApi();
  const akun = usePrivy().user?.id ?? "";
  const tadi = terakhir?.akun === akun && akun !== "" ? terakhir : null;
  const [overview, setOverviewMentah] = useState<DirectOverview | null>(
    () => tadi?.overview ?? null,
  );
  const [wallet, setWallet] = useState<WalletView | null>(
    () => tadi?.wallet ?? null,
  );
  const setOverview = useCallback(
    (baru: DirectOverview) => {
      terakhir = {
        akun,
        overview: baru,
        wallet: terakhir?.akun === akun ? terakhir.wallet : null,
      };
      setOverviewMentah(baru);
    },
    [akun],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const load = useCallback(async () => {
    const [loans, saldo] = await Promise.all([
      call<DirectOverview>("/direct-loans"),
      // A saldo that cannot be read must not hide the loans.
      call<WalletView>("/wallet").catch(() => null),
    ]);
    setOverview(loans);
    if (saldo) {
      terakhir = { akun, overview: loans, wallet: saldo };
      setWallet(saldo);
    }
  }, [call, setOverview, akun]);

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

  return { overview, wallet, error, busy, run, call, reload };
}
