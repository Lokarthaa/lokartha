import { mockIdrxAbi, toUnits } from "@lokartha/shared";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { fakeReader, poolAddressOf, snapshot } from "../test/pools";
import type { ChainConfig } from "./config";
import { cachedPoolReader, rpcPoolReader } from "./pool-reader";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const A = poolAddressOf("1");
const ref = { poolAddress: A, governanceAddress: poolAddressOf("a") };

describe("cachedPoolReader", () => {
  it("reuses a read, and a failure, until it expires", async () => {
    let now = 0;
    const inner = fakeReader(new Map([[A, snapshot()]]));
    const reader = cachedPoolReader(inner, { nowMs: () => now }, 1000);
    await reader.read(ref);
    await reader.read(ref);
    expect(inner.reads).toBe(1);
    now = 1000;
    await reader.read(ref);
    expect(inner.reads).toBe(2);

    const missing = { ...ref, poolAddress: poolAddressOf("2") };
    await expect(reader.read(missing)).rejects.toThrow();
    await expect(reader.read(missing)).rejects.toThrow();
    expect(inner.reads).toBe(3);
  });
});

describe("rpcPoolReader without a node", () => {
  it("fails instead of answering zeroes", async () => {
    const reader = rpcPoolReader(testConfig.chain, { timeoutMs: 500 });
    await expect(reader.read(ref)).rejects.toThrow();
  });
});

describe.skipIf(skip)("rpcPoolReader on the deployed contracts", () => {
  let chain: TestChain;
  let config: ChainConfig;
  let t: TestApp;
  beforeAll(async () => {
    chain = await testChain();
    config = {
      rpcUrl: chain.rpcUrl,
      chainId: chain.deployments.chainId,
      keys: chain.keys,
      feeRecipient: chain.deployments.feeRecipient,
      deployments: chain.deployments,
    };
    t = await testApp({ chain: config });
  });
  afterAll(async () => {
    await t?.close();
    await chain?.stop();
  });

  it("reads a pool's counters, balance and parameters", async () => {
    const koperasi = await seedKoperasi(t, "baca");
    const pool = await seedPool(t, koperasi.koperasiId, chain);
    const testnet = defineChain({
      id: chain.deployments.chainId,
      name: "test",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [chain.rpcUrl] } },
    });
    const bridge = createWalletClient({
      account: privateKeyToAccount(chain.keys.bridge),
      chain: testnet,
      transport: http(chain.rpcUrl),
    });
    const hash = await bridge.writeContract({
      address: chain.deployments.mockIdrx,
      abi: mockIdrxAbi,
      functionName: "mintToPool",
      args: [
        pool.poolAddress,
        toUnits(5_000_000),
        0,
        keccak256(toHex("deposit-1")),
        `0x${"00".repeat(32)}`,
      ],
    });
    await createPublicClient({
      chain: testnet,
      transport: http(chain.rpcUrl),
      pollingInterval: 50,
    }).waitForTransactionReceipt({ hash });

    const read = await rpcPoolReader(config).read(pool);

    expect(read).toMatchObject({
      tokenBalance: toUnits(5_000_000),
      idleCash: toUnits(5_000_000),
      outstandingPrincipal: 0n,
      pendingWithdrawals: 0n,
      poolValue: toUnits(5_000_000),
      paused: false,
      params: {
        aprBps: [1800, 2100, 2400],
        maxLoanBps: 2000,
        singleApprovalLimit: toUnits(10_000_000),
        withdrawDelaySeconds: 172_800,
        serviceFeeBps: 0,
      },
    });
    expect(read.blockNumber).toBeGreaterThan(0n);
  });

  it("refuses a node on another chain", async () => {
    const reader = rpcPoolReader({ ...config, chainId: 84_532 });
    await expect(reader.read(ref)).rejects.toThrow(/chain/);
  });
});
