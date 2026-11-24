import {
  KoperasiOverview,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  UNITS_PER_RUPIAH,
} from "@lokartha/shared";
import { asc, count, desc, isNull } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import type { Db } from "../db/client";
import {
  applications,
  koperasi,
  reconciliationAlarms,
  reconciliationRuns,
} from "../db/schema";

/** How many pools are read from the chain at once. */
const POOL_READ_BATCH = 20;

const floorRupiah = (units: bigint): number => Number(units / UNITS_PER_RUPIAH);

interface PoolFigures {
  paused: boolean;
  idleCash: bigint;
  outstanding: bigint;
}

/** Each pool's pause flag and cash counters at `blockNumber`, in batches. */
async function readPools(
  client: PublicClient,
  pools: Address[],
  blockNumber: bigint,
): Promise<PoolFigures[]> {
  const figures: PoolFigures[] = [];
  for (let i = 0; i < pools.length; i += POOL_READ_BATCH) {
    figures.push(
      ...(await Promise.all(
        pools.slice(i, i + POOL_READ_BATCH).map(async (address) => {
          const from = { address, abi: koperasiPoolAbi, blockNumber } as const;
          const [paused, idleCash, outstanding] = await Promise.all([
            client.readContract({ ...from, functionName: "paused" }),
            client.readContract({ ...from, functionName: "idleCash" }),
            client.readContract({
              ...from,
              functionName: "outstandingPrincipal",
            }),
          ]);
          return { paused, idleCash, outstanding };
        }),
      )),
    );
  }
  return figures;
}

/**
 * Every koperasi as the Lokartha admin sees it: whether it has a pool, the
 * pool's pause flags and cash counters (all read at one block), its loans by
 * the database's status, its open reconciliation alarms and its last run. The
 * only name in it is the koperasi's own.
 */
export async function readKoperasiOverview(deps: {
  db: Db;
  client: PublicClient;
  /** The factory, whose global pause flag every pool obeys. */
  factory: Address;
}): Promise<KoperasiOverview> {
  const { db, client, factory } = deps;
  const [rows, loanRows, alarmRows, runRows] = await Promise.all([
    db
      .select({
        id: koperasi.id,
        name: koperasi.name,
        poolAddress: koperasi.poolAddress,
      })
      .from(koperasi)
      .orderBy(asc(koperasi.createdAt), asc(koperasi.id)),
    db
      .select({
        koperasiId: applications.koperasiId,
        status: applications.status,
        n: count(),
      })
      .from(applications)
      .groupBy(applications.koperasiId, applications.status),
    db
      .select({ koperasiId: reconciliationAlarms.koperasiId, n: count() })
      .from(reconciliationAlarms)
      .where(isNull(reconciliationAlarms.resolvedAt))
      .groupBy(reconciliationAlarms.koperasiId),
    db
      .selectDistinctOn([reconciliationRuns.koperasiId], {
        koperasiId: reconciliationRuns.koperasiId,
        status: reconciliationRuns.status,
        simDay: reconciliationRuns.simDay,
      })
      .from(reconciliationRuns)
      .orderBy(reconciliationRuns.koperasiId, desc(reconciliationRuns.simDay)),
  ]);

  const pooled = rows.filter((row) => row.poolAddress !== null);
  // One block for every figure, so they describe the same moment (never a cached block number).
  let blockNumber: bigint | null = null;
  let globalPaused: boolean | null = null;
  let figures: PoolFigures[] = [];
  if (pooled.length > 0) {
    blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const [global, read] = await Promise.all([
      client.readContract({
        address: factory,
        abi: koperasiPoolFactoryAbi,
        functionName: "globalPaused",
        blockNumber,
      }),
      readPools(
        client,
        pooled.map((row) => getAddress(row.poolAddress ?? "")),
        blockNumber,
      ),
    ]);
    globalPaused = global;
    figures = read;
  }
  const figuresOf = new Map(pooled.map((row, i) => [row.id, figures[i]]));

  const item = (row: (typeof rows)[number]) => {
    const chain = figuresOf.get(row.id);
    const run = runRows.find((r) => r.koperasiId === row.id);
    return {
      id: row.id,
      name: row.name,
      hasPool: row.poolAddress !== null,
      paused: chain ? chain.paused : null,
      globalPaused: chain ? globalPaused : null,
      idleCash: chain ? floorRupiah(chain.idleCash) : null,
      idleCashUnits: chain ? chain.idleCash.toString() : null,
      outstandingPrincipal: chain ? floorRupiah(chain.outstanding) : null,
      outstandingPrincipalUnits: chain ? chain.outstanding.toString() : null,
      loans: Object.fromEntries(
        loanRows
          .filter((loan) => loan.koperasiId === row.id)
          .map((loan) => [loan.status, loan.n]),
      ),
      openAlarms: alarmRows.find((a) => a.koperasiId === row.id)?.n ?? 0,
      lastReconciliation: run
        ? { status: run.status, simDay: run.simDay }
        : null,
    };
  };
  return KoperasiOverview.parse({
    blockNumber: blockNumber === null ? null : blockNumber.toString(),
    koperasi: rows.map(item),
  });
}
