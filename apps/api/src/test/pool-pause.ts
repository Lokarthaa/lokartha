import { koperasiPoolAbi } from "@lokartha/shared";
import {
  type Address,
  createWalletClient,
  defineChain,
  http,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { TestChain } from "./chain";

/** Pauses and unpauses a pool from the chain's admin wallet, which holds PAUSER. */
export function poolPauser(
  chain: TestChain,
  client: PublicClient,
): {
  pause(pool: Address): Promise<void>;
  unpause(pool: Address): Promise<void>;
} {
  const wallet = createWalletClient({
    account: privateKeyToAccount(chain.keys.admin),
    chain: defineChain({
      id: chain.deployments.chainId,
      name: "test",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [chain.rpcUrl] } },
    }),
    transport: http(chain.rpcUrl),
  });
  const send =
    (functionName: "pause" | "unpause") =>
    async (pool: Address): Promise<void> => {
      const hash = await wallet.writeContract({
        address: pool,
        abi: koperasiPoolAbi,
        functionName,
      });
      await client.waitForTransactionReceipt({ hash });
    };
  return { pause: send("pause"), unpause: send("unpause") };
}
