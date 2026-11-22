"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback } from "react";
import { api } from "./api";

export type ApiCall = <T>(
  path: string,
  init?: { method?: string; body?: unknown; form?: FormData },
) => Promise<T>;

/** An authenticated API caller bound to the current Privy session. */
export function useApi(): ApiCall {
  const { getAccessToken } = usePrivy();
  return useCallback(
    async <T>(
      path: string,
      init?: { method?: string; body?: unknown; form?: FormData },
    ) => {
      const token = await getAccessToken();
      if (!token) throw new Error("Sesi kedaluwarsa. Masuk ulang.");
      return api<T>(token, path, init);
    },
    [getAccessToken],
  ) as ApiCall;
}
