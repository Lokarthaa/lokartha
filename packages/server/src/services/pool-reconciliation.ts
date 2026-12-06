import { toUnits } from "@lokartha/shared";
import { desc, isNotNull } from "drizzle-orm";
import { type Address, getAddress } from "viem";
import type { PoolReader, PoolSnapshot } from "../chain/pool-reader";
import type { Db } from "../db/client";
import {
  koperasi,
  type PoolReconciliationCheck,
  type PoolReconciliationReason,
  poolReconciliations,
} from "../db/schema";
import { type PoolBook, poolBooks } from "./pool-books";

/** A run is skipped while the last one is younger than this; the scheduler comes every 15 minutes. */
export const RECONCILE_MIN_INTERVAL_MS = 10 * 60_000;

export interface PoolComparison {
  status: "matched" | "mismatched";
  reason: PoolReconciliationReason | null;
  checks: PoolReconciliationCheck[];
}

const check = (
  key: PoolReconciliationCheck["key"],
  actual: bigint,
  expected: bigint,
): PoolReconciliationCheck => ({
  key,
  actualUnits: String(actual),
  expectedUnits: String(expected),
  differenceUnits: String(actual - expected),
  matched: actual === expected,
});

/**
 * Compares a pool with the book, to the last unit:
 * - `cash`: the MockIDRX the pool holds against the koperasi's capital ledger;
 * - `outstanding`: the pool's lent principal against the running loans booked;
 * - `escrow_internal`: the MockIDRX held against the pool's own counters.
 */
export function comparePool(
  chain: PoolSnapshot,
  book: Pick<PoolBook, "cash" | "outstandingPrincipal">,
): PoolComparison {
  const checks = [
    check("cash", chain.tokenBalance, toUnits(book.cash)),
    check(
      "outstanding",
      chain.outstandingPrincipal,
      toUnits(book.outstandingPrincipal),
    ),
    check(
      "escrow_internal",
      chain.tokenBalance,
      chain.idleCash + chain.pendingWithdrawals,
    ),
  ];
  if (checks.every((c) => c.matched)) {
    return { status: "matched", reason: null, checks };
  }
  const empty =
    chain.tokenBalance === 0n &&
    chain.idleCash === 0n &&
    chain.outstandingPrincipal === 0n &&
    chain.pendingWithdrawals === 0n;
  const internal = checks.some(
    (c) => c.key === "escrow_internal" && !c.matched,
  );
  return {
    status: "mismatched",
    reason: internal
      ? "escrow_internal_differs"
      : empty
        ? "pool_empty_on_chain"
        : "book_differs",
    checks,
  };
}

export interface ReconcileSummary {
  matched: number;
  mismatched: number;
  unavailable: number;
}

interface PoolRow {
  id: string;
  poolAddress: Address;
  governanceAddress: Address;
}

async function koperasiWithPools(db: Db): Promise<PoolRow[]> {
  const rows = await db
    .select({
      id: koperasi.id,
      poolAddress: koperasi.poolAddress,
      governanceAddress: koperasi.governanceAddress,
    })
    .from(koperasi)
    .where(isNotNull(koperasi.poolAddress));
  return rows.flatMap((row) =>
    row.poolAddress && row.governanceAddress
      ? [
          {
            id: row.id,
            poolAddress: getAddress(row.poolAddress),
            governanceAddress: getAddress(row.governanceAddress),
          },
        ]
      : [],
  );
}

/**
 * Checks every koperasi pool against the book and records one result each. A
 * pool that cannot be read is recorded as unavailable, with no figures. The
 * chain and the database are read one after the other, so a payment landing in
 * between shows as a difference until the next run.
 */
export async function reconcilePools(
  db: Db,
  reader: PoolReader,
  nowMs: number,
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = {
    matched: 0,
    mismatched: 0,
    unavailable: 0,
  };
  const pools = await koperasiWithPools(db);
  if (pools.length === 0) return summary;
  const reads = await Promise.allSettled(
    pools.map((pool) => reader.read(pool)),
  );
  const books = await poolBooks(db);
  const checkedAt = new Date(nowMs);
  const rows = pools.flatMap(
    (pool, i): (typeof poolReconciliations.$inferInsert)[] => {
      const read = reads[i];
      const book = books.get(pool.id);
      if (!read || !book) return [];
      const base = {
        koperasiId: pool.id,
        poolAddress: pool.poolAddress,
        checkedAt,
      };
      if (read.status === "rejected") {
        summary.unavailable += 1;
        return [
          { ...base, status: "unavailable", reason: "chain_unreachable" },
        ];
      }
      const result = comparePool(read.value, book);
      summary[result.status] += 1;
      return [
        { ...base, ...result, blockNumber: String(read.value.blockNumber) },
      ];
    },
  );
  await db.insert(poolReconciliations).values(rows);
  return summary;
}

/** `reconcilePools`, unless a run was recorded less than the minimum interval ago (then null). */
export async function reconcilePoolsIfDue(
  db: Db,
  reader: PoolReader,
  nowMs: number,
): Promise<ReconcileSummary | null> {
  const [last] = await db
    .select({ checkedAt: poolReconciliations.checkedAt })
    .from(poolReconciliations)
    .orderBy(desc(poolReconciliations.checkedAt))
    .limit(1);
  if (last && nowMs - last.checkedAt.getTime() < RECONCILE_MIN_INTERVAL_MS) {
    return null;
  }
  return reconcilePools(db, reader, nowMs);
}
