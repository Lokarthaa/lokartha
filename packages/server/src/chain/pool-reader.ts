import {
  koperasiPoolAbi,
  mockIdrxAbi,
  poolGovernanceAbi,
} from "@lokartha/shared";
import { type Address, createPublicClient, http } from "viem";
import type { Clock } from "../clock";
import type { ChainConfig } from "./config";

export interface PoolAddresses {
  poolAddress: Address;
  governanceAddress: Address;
}

/** One pool as the chain has it at `blockNumber`. Amounts are token units. */
export interface PoolSnapshot {
  blockNumber: bigint;
  /** MockIDRX the pool contract holds. */
  tokenBalance: bigint;
  idleCash: bigint;
  outstandingPrincipal: bigint;
  pendingWithdrawals: bigint;
  poolValue: bigint;
  paused: boolean;
  params: {
    aprBps: readonly number[];
    maxLoanBps: number;
    singleApprovalLimit: bigint;
    withdrawDelaySeconds: number;
    serviceFeeBps: number;
  };
}

/**
 * Where pool figures come from. The app reads the contracts over RPC; an
 * implementation over the indexer only has to answer this.
 */
export interface PoolReader {
  /** Rejects when the pool cannot be read; never answers made-up zeroes. */
  read(pool: PoolAddresses): Promise<PoolSnapshot>;
}

const RPC_TIMEOUT_MS = 5_000;

/** Reads KoperasiPool, PoolGovernance and MockIDRX, all at one block. */
export function rpcPoolReader(
  config: ChainConfig,
  options: { timeoutMs?: number } = {},
): PoolReader {
  // A client of its own: a page must not wait as long as the relayer may.
  const client = createPublicClient({
    transport: http(config.rpcUrl, {
      timeout: options.timeoutMs ?? RPC_TIMEOUT_MS,
      retryCount: 1,
    }),
  });
  return {
    async read({ poolAddress, governanceAddress }) {
      const [chainId, blockNumber] = await Promise.all([
        client.getChainId(),
        client.getBlockNumber({ cacheTime: 0 }),
      ]);
      if (chainId !== config.chainId) {
        throw new Error("the RPC node serves another chain");
      }
      const pool = { address: poolAddress, abi: koperasiPoolAbi, blockNumber };
      const [
        tokenBalance,
        idleCash,
        outstandingPrincipal,
        pendingWithdrawals,
        poolValue,
        paused,
        params,
      ] = await Promise.all([
        client.readContract({
          address: config.deployments.mockIdrx,
          abi: mockIdrxAbi,
          functionName: "balanceOf",
          args: [poolAddress],
          blockNumber,
        }),
        client.readContract({ ...pool, functionName: "idleCash" }),
        client.readContract({ ...pool, functionName: "outstandingPrincipal" }),
        client.readContract({ ...pool, functionName: "pendingWithdrawals" }),
        client.readContract({ ...pool, functionName: "poolValue" }),
        client.readContract({ ...pool, functionName: "paused" }),
        client.readContract({
          address: governanceAddress,
          abi: poolGovernanceAbi,
          functionName: "getParams",
          blockNumber,
        }),
      ]);
      return {
        blockNumber,
        tokenBalance,
        idleCash,
        outstandingPrincipal,
        pendingWithdrawals,
        poolValue,
        paused,
        params: {
          aprBps: [...params.aprBps],
          maxLoanBps: params.maxLoanBps,
          singleApprovalLimit: params.singleApprovalLimit,
          withdrawDelaySeconds: params.withdrawDelay,
          serviceFeeBps: params.serviceFeeBps,
        },
      };
    },
  };
}

/** Keeps each pool's last read, or failure, for `ttlMs`, so visitors do not each reach the node. */
export function cachedPoolReader(
  inner: PoolReader,
  clock: Clock,
  ttlMs: number,
): PoolReader {
  const kept = new Map<
    Address,
    { atMs: number; result: Promise<PoolSnapshot> }
  >();
  return {
    read(pool) {
      const nowMs = clock.nowMs();
      const hit = kept.get(pool.poolAddress);
      if (hit && nowMs - hit.atMs < ttlMs) return hit.result;
      const result = inner.read(pool);
      // Handled by whoever awaits it; this only keeps a kept failure quiet.
      result.catch(() => {});
      kept.set(pool.poolAddress, { atMs: nowMs, result });
      return result;
    },
  };
}
