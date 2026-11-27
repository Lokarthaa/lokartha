import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestChain, testChain } from "../test/chain";
import { chainClients } from "./clients";
import type { ChainConfig } from "./config";
import { verifyChainSetup } from "./startup";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

describe.skipIf(skip)("verifyChainSetup", () => {
  let chain: TestChain;
  let config: ChainConfig;

  beforeAll(async () => {
    chain = await testChain();
    config = {
      rpcUrl: chain.rpcUrl,
      chainId: chain.deployments.chainId,
      keys: {
        relayer: chain.keys.relayer,
        attestor: chain.keys.attestor,
        scorer: chain.keys.scorer,
        bridge: chain.keys.bridge,
      },
      feeRecipient: chain.deployments.roles.deployer,
      deployments: chain.deployments,
    };
  });
  afterAll(async () => {
    await chain.stop();
  });

  const verify = (overrides: Partial<ChainConfig>) => {
    const used = { ...config, ...overrides };
    return verifyChainSetup(used, chainClients(used).public);
  };

  it("accepts the deployed role keys on the configured chain", async () => {
    await expect(verify({})).resolves.toBeUndefined();
  });

  it("refuses a role key that is not the deployed role, naming the role but never a key", async () => {
    const swapped = {
      ...config.keys,
      relayer: chain.keys.attestor,
      attestor: chain.keys.relayer,
    };
    const error = await verify({ keys: swapped }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("RELAYER_PRIVATE_KEY");
    expect(message).toContain("ATTESTOR_PRIVATE_KEY");
    expect(message).not.toContain("SCORER_PRIVATE_KEY");
    for (const key of [chain.keys.relayer, chain.keys.attestor]) {
      expect(message).not.toContain(key);
      expect(message).not.toContain(key.slice(2));
    }
  });

  it("refuses an endpoint on another chain", async () => {
    await expect(verify({ chainId: config.chainId + 1 })).rejects.toThrow(
      `answers with chain ${config.chainId}, CHAIN_ID is ${config.chainId + 1}`,
    );
  });

  it("refuses an endpoint that cannot be reached", async () => {
    await expect(verify({ rpcUrl: "http://127.0.0.1:1" })).rejects.toThrow(
      "CHAIN_RPC_URL cannot be reached",
    );
  });
});
