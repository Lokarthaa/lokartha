import { koperasiPoolFactoryAbi } from "@lokartha/shared";
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import { type TestChain, testChain } from "./chain";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

describe.skipIf(skip)("testChain", () => {
  const started: TestChain[] = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((chain) => chain.stop()));
  });
  const start = async (): Promise<TestChain> => {
    const chain = await testChain();
    started.push(chain);
    return chain;
  };

  it("serves the deployed contracts", async () => {
    const chain = await start();
    const client = createPublicClient({ transport: http(chain.rpcUrl) });
    const registry = await client.readContract({
      address: chain.deployments.factory,
      abi: koperasiPoolFactoryAbi,
      functionName: "attestations",
    });
    expect(registry).toBe(chain.deployments.attestationRegistry);
  });

  it("holds the role keys deployed with the contracts", async () => {
    const chain = await start();
    for (const role of ["relayer", "attestor", "scorer", "bridge"] as const) {
      expect(privateKeyToAccount(chain.keys[role]).address).toBe(
        chain.deployments.roles[role],
      );
    }
    expect(new Set(chain.keys.spare).size).toBe(chain.keys.spare.length);
    expect(chain.keys.spare.length).toBeGreaterThanOrEqual(3);
  });

  it("gives every call its own isolated chain", async () => {
    const [a, b] = await Promise.all([start(), start()]);
    expect(a.rpcUrl).not.toBe(b.rpcUrl);
    const { keys, deployments } = a;
    const clients = chainClients({
      rpcUrl: a.rpcUrl,
      chainId: deployments.chainId,
      keys: {
        relayer: keys.relayer,
        attestor: keys.attestor,
        scorer: keys.scorer,
        bridge: keys.bridge,
      },
      feeRecipient: deployments.roles.deployer,
      deployments,
    });
    const hash = await clients.wallets.relayer.sendTransaction({
      to: deployments.roles.deployer,
      value: 1n,
    });
    await clients.public.waitForTransactionReceipt({ hash });
    const nonceOn = (rpcUrl: string): Promise<number> =>
      createPublicClient({ transport: http(rpcUrl) }).getTransactionCount({
        address: deployments.roles.relayer,
      });
    expect(await nonceOn(a.rpcUrl)).toBe(1);
    expect(await nonceOn(b.rpcUrl)).toBe(0);
  });

  it("stops the chain", async () => {
    const chain = await testChain();
    await chain.stop();
    const client = createPublicClient({ transport: http(chain.rpcUrl) });
    await expect(client.getChainId()).rejects.toThrow();
  });
});
