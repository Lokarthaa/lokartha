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
import { createNonceManager, jsonRpc } from "viem/nonce";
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

/** How long a read of the chain may take before it is given up (ms). */
export const RPC_TIMEOUT_MS = 8_000;

/** Builds the viem clients for the configured chain. */
export function chainClients(config: ChainConfig): ChainClients {
  const chain = defineChain({
    id: config.chainId,
    name: `chain-${config.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
  const transport = http(config.rpcUrl);
  // Reads give up after a few seconds and one more try: a node that hangs must
  // not hold the relayer or the sweeper for viem's default minute.
  const readTransport = http(config.rpcUrl, {
    timeout: RPC_TIMEOUT_MS,
    retryCount: 1,
  });
  // One manager per client set, not viem's shared one: its nonces are keyed by
  // address and chain id, so two chains with the same id would share state.
  const nonceManager = createNonceManager({ source: jsonRpc() });
  const walletFor = (sender: Sender): SenderWallet =>
    createWalletClient({
      account: privateKeyToAccount(config.keys[sender], { nonceManager }),
      chain,
      transport,
    });
  const wallets: Record<Sender, SenderWallet> = {
    relayer: walletFor("relayer"),
    attestor: walletFor("attestor"),
    scorer: walletFor("scorer"),
    bridge: walletFor("bridge"),
  };
  return {
    public: createPublicClient({ chain, transport: readTransport }),
    wallets,
  };
}
