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
import { record, relayed } from "@/components/direct/book-wallet";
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
/** Signs typed data with the saldo wallet at `address`, out of sight. */
export function useTandaTanganSaldo(): (
  typedData: SaldoPermit["typedData"],
) => Promise<string> {
  const { signTypedData } = useSignTypedData();
  return useCallback(
    async (typedData) => {
      const message = typedData.message;
      // The signer: `holder` (redeem), `from` (transfer) or `owner` (permit).
      const address = message.holder ?? message.from ?? message.owner;
      // The signer adds the domain type itself.
      const { EIP712Domain: _, ...types } = typedData.types;
      const { signature } = await signTypedData(
        { ...typedData, types } as Parameters<typeof signTypedData>[0],
        { address, uiOptions: { showWalletUIs: false } },
      );
      return signature;
    },
    [signTypedData],
  );
}

/** Whether the server asked for the saldo wallet's signature instead. */
const mintaTandaTangan = (cause: unknown): boolean =>
  cause instanceof ApiError && cause.code === "SIGNATURE_REQUIRED";

/**
 * Funds a request from the saldo. While the saldo is on chain the server
 * asks for the saldo wallet instead: it holds the room, signs a transfer to
 * the loan book out of sight, and the relayer sends it.
 */
export function useDanaiSaldo(): (
  loanId: string,
  amount: number,
  /** The yearly rate the share lends at; left out for an invoice. */
  aprBps?: number,
) => Promise<void> {
  const call = useApi();
  const tandatangani = useTandaTanganSaldo();
  return useCallback(
    async (loanId, amount, aprBps) => {
      const bunga = aprBps === undefined ? {} : { aprBps };
      try {
        await call(`/direct-loans/${loanId}/fund`, {
          body: { amount, ...bunga, riskAccepted: true },
        });
        return;
      } catch (cause) {
        if (!mintaTandaTangan(cause)) throw cause;
      }
      const via = "saldo";
      try {
        await call(`/direct-loans/${loanId}/fund-wallet/reserve`, {
          body: { amount, ...bunga, via },
        });
      } catch (cause) {
        // A request that is not on the loan book: the saldo wallet sends the
        // money to Lokartha, and the share counts once it has arrived.
        if (
          !(cause instanceof ApiError && cause.code === "LOAN_NOT_ON_CHAIN")
        ) {
          throw cause;
        }
        const permit = await call<SaldoPermit>(
          `/direct-loans/${loanId}/fund/permit`,
          { body: { amount, ...bunga } },
        );
        const signature = await tandatangani(permit.typedData);
        const { jobId } = await call<{ jobId: string }>(
          `/direct-loans/${loanId}/fund/signed`,
          {
            body: {
              amount,
              ...bunga,
              riskAccepted: true,
              authorization: {
                validAfter: permit.validAfter,
                validBefore: permit.validBefore,
                nonce: permit.nonce,
                signature,
              },
            },
          },
        );
        await relayed(call, jobId);
        return;
      }
      const permit = await call<SaldoPermit & { salt: string }>(
        `/direct-loans/${loanId}/fund-wallet/permit`,
        { body: { amount, via } },
      );
      const signature = await tandatangani(permit.typedData);
      const { jobId } = await call<{ jobId: string }>(
        `/direct-loans/${loanId}/fund-wallet/signed`,
        {
          body: {
            amount,
            salt: permit.salt,
            validAfter: permit.validAfter,
            validBefore: permit.validBefore,
            signature,
            riskAccepted: true,
            via,
          },
        },
      );
      const txHash = await relayed(call, jobId);
      await record(call, `/direct-loans/${loanId}/fund-wallet`, {
        txHash,
        riskAccepted: true,
      });
    },
    [call, tandatangani],
  );
}

/**
 * Pays an installment from the saldo. While the saldo is on chain the saldo
 * wallet signs the payment out of sight; it counts once the network has it.
 */
export function useBayarCicilan(): (
  loanId: string,
  amount: number,
) => Promise<void> {
  const call = useApi();
  const tandatangani = useTandaTanganSaldo();
  return useCallback(
    async (loanId, amount) => {
      try {
        await call(`/direct-loans/${loanId}/payments`, { body: { amount } });
        return;
      } catch (cause) {
        if (!mintaTandaTangan(cause)) throw cause;
      }
      const permit = await call<SaldoPermit & { amount: number }>(
        `/direct-loans/${loanId}/payments/permit`,
        { body: { amount } },
      );
      const signature = await tandatangani(permit.typedData);
      const { jobId } = await call<{ jobId: string }>(
        `/direct-loans/${loanId}/payments/signed`,
        {
          body: {
            amount: permit.amount,
            authorization: {
              validAfter: permit.validAfter,
              validBefore: permit.validBefore,
              nonce: permit.nonce,
              signature,
            },
          },
        },
      );
      await relayed(call, jobId);
    },
    [call, tandatangani],
  );
}

export function useIzinSaldo(): (
  action: "redeem" | "transfer",
  amount: number,
) => Promise<IzinSaldo | undefined> {
  const call = useApi();
  const tandatangani = useTandaTanganSaldo();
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
      const signature = await tandatangani(permit.typedData);
      return {
        validAfter: permit.validAfter,
        validBefore: permit.validBefore,
        nonce: permit.nonce,
        signature,
      };
    },
    [call, tandatangani],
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
