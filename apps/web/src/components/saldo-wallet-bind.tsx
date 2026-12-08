"use client";

import {
  type ConnectedWallet,
  useCreateWallet,
  usePrivy,
  useSignMessage,
  useWallets,
} from "@privy-io/react-auth";
import { useEffect, useRef } from "react";
import { useApi } from "@/lib/use-api";

/** The account's Lokartha wallet: the one Privy made for it, never one the user brought. */
export function useSaldoWallet(): ConnectedWallet | null {
  const { wallets } = useWallets();
  return wallets.find((row) => row.walletClientType === "privy") ?? null;
}

/**
 * Gives every signed-in account its Lokartha wallet, whose IDRX is the saldo,
 * and binds it to the account once. All of it happens out of sight: no popup,
 * nothing to approve, no fee.
 */
export function SaldoWalletBind() {
  const { ready, authenticated, user } = usePrivy();
  const { ready: walletsReady } = useWallets();
  const wallet = useSaldoWallet();
  const { createWallet } = useCreateWallet();
  const { signMessage } = useSignMessage();
  const call = useApi();
  const tried = useRef<string | null>(null);
  const account = user?.id ?? null;
  const address = wallet?.address ?? null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per account and wallet
  useEffect(() => {
    if (!ready || !authenticated || !walletsReady || !account) return;
    const key = `${account}:${address ?? "none"}`;
    if (tried.current === key) return;
    tried.current = key;
    (async () => {
      if (!address) {
        // Made before embedded wallets were on for everyone: make it now.
        await createWallet();
        return; // The new wallet comes back through useWallets.
      }
      const me = await call<{ saldoAddress: string | null }>("/me");
      if (me.saldoAddress) return;
      const { message } = await call<{ message: string }>(
        "/me/wallet/challenge",
        { body: {} },
      );
      const { signature } = await signMessage(
        { message },
        { address, uiOptions: { showWalletUIs: false } },
      );
      await call("/me/saldo-wallet", { body: { address, signature } });
    })().catch((cause) => {
      console.error("saldo wallet could not be bound", cause);
    });
  }, [ready, authenticated, walletsReady, account, address]);

  return null;
}
