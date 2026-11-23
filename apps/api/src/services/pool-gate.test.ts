import { koperasiPoolAbi } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Address, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import type { ApiConfig } from "../config";
import { koperasi } from "../db/schema";
import { seedKoperasi, seedPool, type TestApp, testApp } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { requireNotPaused } from "./pool-gate";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

describe.skipIf(skip)("requireNotPaused", () => {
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

  /** Send `functionName` to the pool from the deployer, which holds PAUSER and ADMIN on the factory. */
  async function asDeployer(
    pool: Address,
    functionName: "pause" | "unpause",
  ): Promise<void> {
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
    const hash = await wallet.writeContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName,
    });
    await clients.public.waitForTransactionReceipt({ hash });
  }

  it("passes while the pool runs and refuses with 409 POOL_PAUSED once it is paused", async () => {
    const { koperasiId } = await seedKoperasi(t, "gate-pause");
    const { poolAddress } = await seedPool(t, koperasiId, chain);
    const ctx = { db: t.db, client: clients.public };

    await expect(requireNotPaused(ctx, koperasiId)).resolves.toBeUndefined();
    await asDeployer(poolAddress, "pause");
    await expect(requireNotPaused(ctx, koperasiId)).rejects.toMatchObject({
      status: 409,
      code: "POOL_PAUSED",
    });
    await asDeployer(poolAddress, "unpause");
    await expect(requireNotPaused(ctx, koperasiId)).resolves.toBeUndefined();
  });

  it("answers 409 POOL_NOT_READY for a koperasi without a pool", async () => {
    const { koperasiId } = await seedKoperasi(t, "gate-nopool");
    await expect(
      requireNotPaused({ db: t.db, client: clients.public }, koperasiId),
    ).rejects.toMatchObject({ status: 409, code: "POOL_NOT_READY" });
    const [row] = await t.db
      .select({ pool: koperasi.poolAddress })
      .from(koperasi)
      .where(eq(koperasi.id, koperasiId));
    expect(row?.pool).toBeNull();
  });
});
