"use client";

import {
  type ConnectedWallet,
  useCreateWallet,
  usePrivy,
  useSignMessage,
  useSignTypedData,
  useWallets,
} from "@privy-io/react-auth";
import { useCallback, useEffect, useRef } from "react";
import { ApiError } from "@/lib/api";
import { useApi } from "@/lib/use-api";

/** The saldo wallet's signature that lets Lokartha move money out for the user. */
export interface IzinSaldo {
  validAfter: number;
  validBefore: number;
  nonce: string;
  signature: string;
}

interface SaldoPermit {
  validAfter: number;
  validBefore: number;
  nonce: string;
  typedData: {
    domain: Record<string, unknown>;
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, string>;
  };
}

/**
 * Signs, out of sight, the permission to move `amount` Rupiah out of the
 * saldo: a "redeem" (to a bank, an e-wallet or a QRIS merchant) or a
 * "transfer" (to the user's own connected wallet). Answers undefined while
 * the saldo is still kept by Lokartha rather than on chain: then nothing
 * needs signing.
 */
export function useIzinSaldo(): (
  action: "redeem" | "transfer",
  amount: number,
) => Promise<IzinSaldo | undefined> {
  const call = useApi();
  const { signTypedData } = useSignTypedData();
  return useCallback(
    async (action, amount) => {
      let permit: SaldoPermit;
      try {
        permit = await call<SaldoPermit>("/wallet/saldo-permit", {
          body: { action, amount },
        });
      } catch (cause) {
        if (cause instanceof ApiError && cause.code === "SALDO_NOT_ONCHAIN") {
          return undefined;
        }
        throw cause;
      }
      const { typedData } = permit;
      const address = typedData.message.holder ?? typedData.message.from;
      // The signer adds the domain type itself.
      const { EIP712Domain: _, ...types } = typedData.types;
      const { signature } = await signTypedData(
        { ...typedData, types } as Parameters<typeof signTypedData>[0],
        { address, uiOptions: { showWalletUIs: false } },
      );
      return {
        validAfter: permit.validAfter,
        validBefore: permit.validBefore,
        nonce: permit.nonce,
        signature,
      };
    },
    [call, signTypedData],
  );
}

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
