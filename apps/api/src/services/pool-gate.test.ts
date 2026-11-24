import { koperasiPoolAbi, koperasiPoolFactoryAbi } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Address, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import type { ApiConfig } from "../config";
import { koperasi } from "../db/schema";
import { seedKoperasi, seedPool, type TestApp, testApp } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { assertNotPaused, poolOf } from "./pool-gate";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

describe.skipIf(skip)("assertNotPaused", () => {
  let chain: TestChain;
  let t: TestApp;
  let clients: ReturnType<typeof chainClients>;

  beforeAll(async () => {
    chain = await testChain();
    const chainConfig: ApiConfig["chain"] = {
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
    clients = chainClients(chainConfig);
    t = await testApp({ chain: chainConfig });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  beforeEach(async () => {
    await t.reset();
  });

  const deployer = () =>
    createWalletClient({
      account: privateKeyToAccount(chain.keys.admin),
      chain: defineChain({
        id: chain.deployments.chainId,
        name: "test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [chain.rpcUrl] } },
      }),
      transport: http(chain.rpcUrl),
    });

  /** Send `functionName` to the pool from the deployer, which holds PAUSER and ADMIN on the factory. */
  async function asDeployer(
    pool: Address,
    functionName: "pause" | "unpause",
  ): Promise<void> {
    const hash = await deployer().writeContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName,
    });
    await clients.public.waitForTransactionReceipt({ hash });
  }

  /** The global pause, sent to the factory by the same wallet. */
  async function globally(
    functionName: "pauseAll" | "unpauseAll",
  ): Promise<void> {
    const hash = await deployer().writeContract({
      address: chain.deployments.factory,
      abi: koperasiPoolFactoryAbi,
      functionName,
    });
    await clients.public.waitForTransactionReceipt({ hash });
  }

  it("passes while the pool runs and refuses with 409 POOL_PAUSED once it is paused", async () => {
    const { koperasiId } = await seedKoperasi(t, "gate-pause");
    const { poolAddress } = await seedPool(t, koperasiId, chain);
    const gate = async (): Promise<void> =>
      assertNotPaused(clients.public, (await poolOf(t.db, koperasiId)).pool);

    await expect(gate()).resolves.toBeUndefined();
    await asDeployer(poolAddress, "pause");
    await expect(gate()).rejects.toMatchObject({
      status: 409,
      code: "POOL_PAUSED",
    });
    await asDeployer(poolAddress, "unpause");
    await expect(gate()).resolves.toBeUndefined();
  });

  it("refuses every pool while the global pause is on, and passes again after it is lifted", async () => {
    const first = await seedKoperasi(t, "gate-global-a");
    const second = await seedKoperasi(t, "gate-global-b");
    await seedPool(t, first.koperasiId, chain);
    await seedPool(t, second.koperasiId, chain);
    const gate = async (koperasiId: string): Promise<void> =>
      assertNotPaused(clients.public, (await poolOf(t.db, koperasiId)).pool);

    await globally("pauseAll");
    for (const { koperasiId } of [first, second]) {
      await expect(gate(koperasiId)).rejects.toMatchObject({
        status: 409,
        code: "POOL_PAUSED",
      });
    }
    await globally("unpauseAll");
    for (const { koperasiId } of [first, second]) {
      await expect(gate(koperasiId)).resolves.toBeUndefined();
    }
  });

  it("answers 409 POOL_NOT_READY for a koperasi without a pool", async () => {
    const { koperasiId } = await seedKoperasi(t, "gate-nopool");
    await expect(poolOf(t.db, koperasiId)).rejects.toMatchObject({
      status: 409,
      code: "POOL_NOT_READY",
    });
    const [row] = await t.db
      .select({ pool: koperasi.poolAddress })
      .from(koperasi)
      .where(eq(koperasi.id, koperasiId));
    expect(row?.pool).toBeNull();
  });
});
