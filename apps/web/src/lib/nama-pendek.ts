"use client";

import { usePrivy } from "@privy-io/react-auth";

/** The signed-in person's first name and initial, for a top bar's chip. */
export function useNamaPendek(): { nama: string; huruf: string } | null {
  const { ready, authenticated, user } = usePrivy();
  if (!ready || !authenticated || !user) return null;
  const penuh =
    user.google?.name ??
    user.email?.address?.split("@")[0] ??
    user.google?.email?.split("@")[0] ??
    null;
  if (!penuh) return { nama: "", huruf: "?" };
  const [depan = penuh, kedua] = penuh.trim().split(/\s+/);
  return {
    nama: kedua ? `${depan} ${kedua.charAt(0).toUpperCase()}.` : depan,
    huruf: depan.charAt(0).toUpperCase(),
  };
}
