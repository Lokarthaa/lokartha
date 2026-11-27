import { getAddress, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type ChainConfig, SENDERS } from "./config";

/**
 * Checks, before the API serves anything, that it is pointed at the chain it
 * was configured for and holds the keys the contracts expect: the endpoint
 * answers with `CHAIN_ID`, and each role key is the address the deployment
 * gave that role (a key for another account would sign transactions the
 * contracts refuse, one by one, long after startup).
 *
 * Throws one error naming every problem. It names roles and public addresses,
 * never a key.
 */
export async function verifyChainSetup(
  config: ChainConfig,
  client: Pick<PublicClient, "getChainId">,
): Promise<void> {
  const problems: string[] = [];
  for (const sender of SENDERS) {
    const held = privateKeyToAccount(config.keys[sender]).address;
    const deployed = getAddress(config.deployments.roles[sender]);
    if (held !== deployed) {
      problems.push(
        `${sender.toUpperCase()}_PRIVATE_KEY is the key of ${held}, not of the deployed ${sender} ${deployed}`,
      );
    }
  }
  try {
    const actual = await client.getChainId();
    if (actual !== config.chainId) {
      problems.push(
        `CHAIN_RPC_URL answers with chain ${actual}, CHAIN_ID is ${config.chainId}`,
      );
    }
  } catch {
    problems.push("CHAIN_RPC_URL cannot be reached");
  }
  if (problems.length > 0) {
    throw new Error(`Chain setup is wrong: ${problems.join("; ")}`);
  }
}
