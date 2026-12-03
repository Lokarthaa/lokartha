import type { Address, Hex } from "viem";
import type { Deployments } from "./deployments";

/** The accounts that send transactions, one key per role (PRD 11.3). */
export type Sender = "relayer" | "attestor" | "scorer" | "bridge";

export const SENDERS: readonly Sender[] = [
  "relayer",
  "attestor",
  "scorer",
  "bridge",
];

export interface ChainConfig {
  rpcUrl: string;
  chainId: number;
  /** One distinct private key per sender role. */
  keys: Record<Sender, Hex>;
  /** Receives pool service fees. */
  feeRecipient: Address;
  deployments: Deployments;
  /** The USDC to MockIDRX swap. When set, a USDC top-up goes through it at its rate; otherwise it is a plain transfer. */
  usdcSwap?: Address;
}
