import { BASE_SEPOLIA_CHAIN_ID } from "@lokartha/shared";
import { asc, desc, eq } from "drizzle-orm";
import { type Address, getAddress } from "viem";
import type { ChainConfig } from "../chain/config";
import type { PoolReader, PoolSnapshot } from "../chain/pool-reader";
import type { Db } from "../db/client";
import {
  koperasi,
  type PoolReconciliationCheck,
  type PoolReconciliationReason,
  type PoolReconciliationStatus,
  poolReconciliations,
} from "../db/schema";
import { type PoolBook, poolBooks } from "./pool-books";

/** How many past checks each pool shows: a day's worth of scheduled runs is 96. */
const HISTORY = 20;

const EXPLORERS: Record<number, string> = {
  [BASE_SEPOLIA_CHAIN_ID]: "https://sepolia.basescan.org",
};

/** Token units (1 rupiah = 100) as rupiah. */
const rupiahOf = (units: bigint | string): number => Number(units) / 100;

export interface PublicCheck {
  key: PoolReconciliationCheck["key"];
  /** What the chain holds. */
  actual: number;
  /** What it is compared with: the book, or for `escrow_internal` the pool's own counters. */
  expected: number;
  difference: number;
  matched: boolean;
}

export interface PublicReconciliation {
  checkedAt: string;
  status: PoolReconciliationStatus;
  reason: PoolReconciliationReason | null;
  blockNumber: string | null;
  checks: PublicCheck[];
}

export interface PublicPool {
  name: string;
  slug: string;
  pool: {
    address: Address;
    governanceAddress: Address;
    explorerUrl: string | null;
    governanceExplorerUrl: string | null;
  } | null;
  onChainStatus: "ok" | "unavailable" | "no_pool";
  onChain: {
    blockNumber: string;
    tokenBalance: number;
    idleCash: number;
    outstandingPrincipal: number;
    pendingWithdrawals: number;
    poolValue: number;
    paused: boolean;
    params: {
      aprBps: number[];
      maxLoanBps: number;
      singleApprovalLimit: number;
      withdrawDelaySeconds: number;
      serviceFeeBps: number;
    };
  } | null;
  book: PoolBook;
  reconciliation: PublicReconciliation | null;
  history: Array<Pick<PublicReconciliation, "checkedAt" | "status">>;
}

export interface PublicPools {
  generatedAt: string;
  network: {
    chainId: number;
    explorerUrl: string | null;
    tokenAddress: Address;
    tokenExplorerUrl: string | null;
  };
  pools: PublicPool[];
}

const onChainView = (
  read: PoolSnapshot,
): NonNullable<PublicPool["onChain"]> => ({
  blockNumber: String(read.blockNumber),
  tokenBalance: rupiahOf(read.tokenBalance),
  idleCash: rupiahOf(read.idleCash),
  outstandingPrincipal: rupiahOf(read.outstandingPrincipal),
  pendingWithdrawals: rupiahOf(read.pendingWithdrawals),
  poolValue: rupiahOf(read.poolValue),
  paused: read.paused,
  params: {
    ...read.params,
    aprBps: [...read.params.aprBps],
    singleApprovalLimit: rupiahOf(read.params.singleApprovalLimit),
  },
});

async function recentChecks(
  db: Db,
  koperasiId: string,
): Promise<PublicReconciliation[]> {
  const rows = await db
    .select()
    .from(poolReconciliations)
    .where(eq(poolReconciliations.koperasiId, koperasiId))
    .orderBy(desc(poolReconciliations.checkedAt))
    .limit(HISTORY);
  return rows.map((row) => ({
    checkedAt: row.checkedAt.toISOString(),
    status: row.status as PoolReconciliationStatus,
    reason: row.reason as PoolReconciliationReason | null,
    blockNumber: row.blockNumber,
    checks: row.checks.map((c) => ({
      key: c.key,
      actual: rupiahOf(c.actualUnits),
      expected: rupiahOf(c.expectedUnits),
      difference: rupiahOf(c.differenceUnits),
      matched: c.matched,
    })),
  }));
}

/**
 * Every koperasi's pool for anyone to read: the chain now, the book's totals
 * and the recorded checks. Only organisations, addresses and totals go out:
 * no person, application or loan. A pool the node cannot answer for is marked
 * unavailable and the rest is still served; the cause stays on the server.
 */
export async function publicPools(
  db: Db,
  chain: ChainConfig,
  reader: PoolReader,
  nowMs: number,
): Promise<PublicPools> {
  const explorer = EXPLORERS[chain.chainId] ?? null;
  const addressUrl = (address: Address) =>
    explorer ? `${explorer}/address/${address}` : null;
  const rows = await db.select().from(koperasi).orderBy(asc(koperasi.name));
  const books = await poolBooks(db);
  const pools = await Promise.all(
    rows.map(async (row): Promise<PublicPool | null> => {
      const book = books.get(row.id);
      if (!book) return null;
      const addresses =
        row.poolAddress && row.governanceAddress
          ? {
              poolAddress: getAddress(row.poolAddress),
              governanceAddress: getAddress(row.governanceAddress),
            }
          : null;
      const [read, checks] = await Promise.all([
        addresses ? reader.read(addresses).then(onChainView, () => null) : null,
        recentChecks(db, row.id),
      ]);
      return {
        name: row.name,
        slug: row.slug,
        pool: addresses
          ? {
              address: addresses.poolAddress,
              governanceAddress: addresses.governanceAddress,
              explorerUrl: addressUrl(addresses.poolAddress),
              governanceExplorerUrl: addressUrl(addresses.governanceAddress),
            }
          : null,
        onChainStatus: !addresses ? "no_pool" : read ? "ok" : "unavailable",
        onChain: read,
        book,
        reconciliation: checks[0] ?? null,
        history: checks.map(({ checkedAt, status }) => ({ checkedAt, status })),
      };
    }),
  );
  return {
    generatedAt: new Date(nowMs).toISOString(),
    network: {
      chainId: chain.chainId,
      explorerUrl: explorer,
      tokenAddress: chain.deployments.mockIdrx,
      tokenExplorerUrl: addressUrl(chain.deployments.mockIdrx),
    },
    pools: pools.filter((pool) => pool !== null),
  };
}
