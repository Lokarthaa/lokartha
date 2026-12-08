"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback } from "react";
import { ApiError, api } from "./api";
import { lupakanToken, simpanToken, tokenCepat } from "./token-cepat";

export type ApiCall = <T>(
  path: string,
  init?: { method?: string; body?: unknown; form?: FormData },
) => Promise<T>;

/**
 * An authenticated API caller bound to the current Privy session. Right after
 * a reload it sends the token this tab used last, so the page does not wait
 * for Privy to load; a refused token falls back to asking Privy.
 */
export function useApi(): ApiCall {
  const { ready, authenticated, user, getAccessToken } = usePrivy();
  const akun = user?.id ?? null;
  return useCallback(
    async <T>(
      path: string,
      init?: { method?: string; body?: unknown; form?: FormData },
    ) => {
      const cepat = tokenCepat(Date.now());
      // Once Privy has answered, its account has the last word.
      const sah = cepat && !(ready && (!authenticated || cepat.sub !== akun));
      if (cepat && !sah) lupakanToken();
      if (cepat && sah) {
        try {
          return await api<T>(cepat.token, path, init);
        } catch (error) {
          // A refused token is checked before any work is done, so asking again is safe.
          if (!(error instanceof ApiError && error.status === 401)) throw error;
          lupakanToken();
        }
      }
      const token = await getAccessToken();
      if (!token) throw new Error("Sesi kedaluwarsa. Masuk ulang.");
      simpanToken(token);
      return api<T>(token, path, init);
    },
    [ready, authenticated, akun, getAccessToken],
  ) as ApiCall;
}
