import {
  type Chain,
  createPublicClient,
  createWalletClient,
  defineChain,
  type HttpTransport,
  http,
  type PublicClient,
  type WalletClient,
} from "viem";
import { type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";
import type { ChainConfig, Sender } from "./config";

/** A wallet bound to one sender account, so `sendTransaction` and `writeContract` need no `account`. */
export type SenderWallet = WalletClient<
  HttpTransport,
  Chain,
  PrivateKeyAccount
>;

export interface ChainClients {
  public: PublicClient;
  /** One wallet per sender role; each signs with its own key. */
  wallets: Record<Sender, SenderWallet>;
}

/** Builds the viem clients for the configured chain. */
export function chainClients(config: ChainConfig): ChainClients {
  const chain = defineChain({
    id: config.chainId,
    name: `chain-${config.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const transport = http(config.rpcUrl);
  const walletFor = (sender: Sender): SenderWallet =>
    createWalletClient({
      account: privateKeyToAccount(config.keys[sender]),
      chain,
      transport,
    });
  const wallets: Record<Sender, SenderWallet> = {
    relayer: walletFor("relayer"),
    attestor: walletFor("attestor"),
    scorer: walletFor("scorer"),
    bridge: walletFor("bridge"),
  };
  return { public: createPublicClient({ chain, transport }), wallets };
}
