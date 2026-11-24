import {
  fromUnits,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  POOL_HISTORY_PAGE,
  type PoolFigures,
  type PoolHistoryItem,
  type PoolLoan,
  type PoolReconciliation,
  type PoolTransparency,
  UNITS_PER_RUPIAH,
} from "@lokartha/shared";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Address, getAddress, type PublicClient } from "viem";
import { loanIdOf } from "../chain/ids";
import type { Db } from "../db/client";
import {
  applications,
  fiatDeposits,
  loanTerms,
  poolChanges,
  poolPauseEvents,
  poolRecoveries,
  reconciliationAlarms,
  reconciliationRuns,
  relayerJobs,
  repayments,
  withdrawals,
} from "../db/schema";
import { poolOf } from "./pool-gate";

/** The application statuses of a loan that has been paid out. */
const DISBURSED = [
  "active",
  "repaid",
  "restructured",
  "defaulted",
  "written_off",
] as const;

/** The pool's `LoanStatus` of a disbursed loan, by its value on chain. */
const LOAN_STATUS_NAMES: Readonly<Record<number, PoolLoan["status"]>> = {
  6: "Active",
  7: "Restructured",
  8: "Repaid",
  9: "Defaulted",
  10: "WrittenOff",
};

/** The pool's `Grade`; D is never signed, so never on a loan. */
const GRADES = ["A", "B", "C"] as const;

/** How many loans are read from the chain at once. */
const LOAN_READ_BATCH = 20;

/** Hex characters of the loan's id on chain (the hash of its application reference) that are shown. */
const REF_LENGTH = 8;

const floorRupiah = (units: bigint): number => Number(units / UNITS_PER_RUPIAH);

export interface TransparencyDeps {
  db: Db;
  client: PublicClient;
  /** The factory, whose global pause flag the pool obeys. */
  factory: Address;
}

/**
 * A pool as its members see it: the chain's figures at one block, its loans
 * by a shortened reference only, the newest events with the hashes of their
 * transactions, and the last reconciliation. Nothing here names a person, a
 * wallet or an application.
 */
export async function readPoolTransparency(
  deps: TransparencyDeps,
  koperasiId: string,
  before: Date | undefined,
): Promise<PoolTransparency> {
  const { db, client, factory } = deps;
  const { pool } = await poolOf(db, koperasiId);
  // The loans the database calls paid out are listed before the block is
  // read: one paid out in between is on chain at that block, never missing.
  const disbursed = await db
    .select({ applicationRef: applications.applicationRef })
    .from(applications)
    .where(
      and(
        eq(applications.koperasiId, koperasiId),
        inArray(applications.status, [...DISBURSED]),
      ),
    )
    .orderBy(desc(applications.createdAt), desc(applications.id));
  // One block for every figure, so they describe the same moment (never a cached block number).
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const [chainLoans, counters, history, reconciliation] = await Promise.all([
    readLoans(client, pool, blockNumber, disbursed),
    readCounters(client, pool, factory, blockNumber),
    readHistory(db, koperasiId, before),
    readReconciliation(db, koperasiId),
  ]);

  const writtenDown = chainLoans.reduce((sum, l) => sum + l.writtenDown, 0n);
  const interest = chainLoans.reduce(
    (sum, l) => sum + (l.interest > 0n ? l.interest : 0n),
    0n,
  );
  const figures: PoolFigures = {
    idleCash: floorRupiah(counters.idleCash),
    idleCashUnits: counters.idleCash.toString(),
    outstandingPrincipal: floorRupiah(counters.outstanding),
    outstandingPrincipalUnits: counters.outstanding.toString(),
    pendingWithdrawals: floorRupiah(counters.pending),
    pendingWithdrawalsUnits: counters.pending.toString(),
    totalWrittenDown: floorRupiah(writtenDown),
    totalWrittenDownUnits: writtenDown.toString(),
    interestReceived: floorRupiah(interest),
    interestReceivedUnits: interest.toString(),
    serviceFee: 0,
    paused: counters.paused,
    globalPaused: counters.globalPaused,
  };
  return {
    figures,
    loans: chainLoans.map((l) => l.loan),
    history,
    reconciliation,
  };
}

interface ReadLoan {
  loan: PoolLoan;
  writtenDown: bigint;
  /** What was paid beyond the principal repaid. */
  interest: bigint;
}

/** The pool's loans at `blockNumber`, skipping any not yet paid out at that block. */
async function readLoans(
  client: PublicClient,
  pool: Address,
  blockNumber: bigint,
  rows: { applicationRef: string }[],
): Promise<ReadLoan[]> {
  const read: (ReadLoan | null)[] = [];
  for (let i = 0; i < rows.length; i += LOAN_READ_BATCH) {
    const batch = rows.slice(i, i + LOAN_READ_BATCH);
    read.push(
      ...(await Promise.all(
        batch.map(async ({ applicationRef }): Promise<ReadLoan | null> => {
          const loanId = loanIdOf(applicationRef);
          const [loan, days] = await Promise.all([
            client.readContract({
              address: pool,
              abi: koperasiPoolAbi,
              functionName: "getLoan",
              args: [loanId],
              blockNumber,
            }),
            client.readContract({
              address: pool,
              abi: koperasiPoolAbi,
              functionName: "daysPastDue",
              args: [loanId],
              blockNumber,
            }),
          ]);
          const status = LOAN_STATUS_NAMES[loan.status];
          const grade = GRADES[loan.grade];
          if (!status || !grade) return null;
          return {
            loan: {
              ref: loanId.slice(2, 2 + REF_LENGTH).toLowerCase(),
              grade,
              principal: fromUnits(loan.principal),
              tenorWeeks: loan.termWeeks,
              status,
              daysPastDue: Number(days),
            },
            writtenDown: loan.writtenDown,
            interest: loan.paid - loan.principalRepaid,
          };
        }),
      )),
    );
  }
  return read.filter((entry): entry is ReadLoan => entry !== null);
}

async function readCounters(
  client: PublicClient,
  pool: Address,
  factory: Address,
  blockNumber: bigint,
): Promise<{
  idleCash: bigint;
  outstanding: bigint;
  pending: bigint;
  paused: boolean;
  globalPaused: boolean;
}> {
  const fromPool = {
    address: pool,
    abi: koperasiPoolAbi,
    blockNumber,
  } as const;
  const [idleCash, outstanding, pending, paused, globalPaused] =
    await Promise.all([
      client.readContract({ ...fromPool, functionName: "idleCash" }),
      client.readContract({
        ...fromPool,
        functionName: "outstandingPrincipal",
      }),
      client.readContract({ ...fromPool, functionName: "pendingWithdrawals" }),
      client.readContract({ ...fromPool, functionName: "paused" }),
      client.readContract({
        address: getAddress(factory),
        abi: koperasiPoolFactoryAbi,
        functionName: "globalPaused",
        blockNumber,
      }),
    ]);
  return { idleCash, outstanding, pending, paused, globalPaused };
}

/** The hash of a job's transaction, only once the chain confirmed it. */
const hashOf = (
  job: { status: string | null; txHash: string | null } | null,
): string | undefined =>
  job?.status === "confirmed" && job.txHash ? job.txHash : undefined;

const item = (
  fields: Omit<PoolHistoryItem, "at"> & { at: Date },
): PoolHistoryItem => ({
  ...fields,
  at: fields.at.toISOString(),
});

/** What a withdrawal that is on chain is called, by its status; others are not on chain yet. */
const WITHDRAWAL_STATUS: Readonly<
  Record<string, "requested" | "paid" | "cancelled">
> = {
  pending: "requested",
  executing: "requested",
  paying_out: "requested",
  blocked: "requested",
  cancelling: "requested",
  paid: "paid",
  cancelled: "cancelled",
};

/** What a change or a recovery that is on chain is called, by its status. */
const PROPOSAL_STATUS: Readonly<
  Record<string, "proposed" | "executed" | "cancelled">
> = {
  pending: "proposed",
  executing: "proposed",
  cancelling: "proposed",
  executed: "executed",
  cancelled: "cancelled",
};

/**
 * The newest events of a pool: each kind is read newest first with its own
 * limit, and the lot is merged, so a page never holds more than the page size
 * and never skips an event inside it. Only events the chain confirmed are
 * listed, with the hash of that transaction.
 */
async function readHistory(
  db: Db,
  koperasiId: string,
  before: Date | undefined,
): Promise<PoolHistoryItem[]> {
  const olderThan = (column: Parameters<typeof lt>[0]): SQL | undefined =>
    before ? lt(column, before) : undefined;
  const requestJob = alias(relayerJobs, "request_job");
  const executeJob = alias(relayerJobs, "execute_job");
  const cancelJob = alias(relayerJobs, "cancel_job");
  const proposeJob = alias(relayerJobs, "propose_job");

  const deposits = db
    .select({
      amount: fiatDeposits.amount,
      at: fiatDeposits.settledAt,
      status: relayerJobs.status,
      txHash: relayerJobs.txHash,
    })
    .from(fiatDeposits)
    .leftJoin(relayerJobs, eq(relayerJobs.id, fiatDeposits.settleJobId))
    .where(
      and(
        eq(fiatDeposits.koperasiId, koperasiId),
        eq(fiatDeposits.status, "settled"),
        isNotNull(fiatDeposits.settledAt),
        olderThan(fiatDeposits.settledAt),
      ),
    )
    .orderBy(desc(fiatDeposits.settledAt))
    .limit(POOL_HISTORY_PAGE);

  const disbursements = db
    .select({
      amount: loanTerms.principal,
      at: relayerJobs.updatedAt,
      status: relayerJobs.status,
      txHash: relayerJobs.txHash,
    })
    .from(relayerJobs)
    .innerJoin(applications, eq(applications.id, relayerJobs.applicationId))
    .innerJoin(loanTerms, eq(loanTerms.applicationId, applications.id))
    .where(
      and(
        eq(applications.koperasiId, koperasiId),
        eq(relayerJobs.kind, "disburse"),
        eq(relayerJobs.status, "confirmed"),
        olderThan(relayerJobs.updatedAt),
      ),
    )
    .orderBy(desc(relayerJobs.updatedAt))
    .limit(POOL_HISTORY_PAGE);

  const payments = db
    .select({
      amount: repayments.amount,
      source: repayments.source,
      at: relayerJobs.updatedAt,
      status: relayerJobs.status,
      txHash: relayerJobs.txHash,
    })
    .from(repayments)
    .innerJoin(applications, eq(applications.id, repayments.applicationId))
    .innerJoin(relayerJobs, eq(relayerJobs.id, repayments.relayerJobId))
    .where(
      and(
        eq(applications.koperasiId, koperasiId),
        eq(repayments.status, "settled"),
        eq(relayerJobs.status, "confirmed"),
        olderThan(relayerJobs.updatedAt),
      ),
    )
    .orderBy(desc(relayerJobs.updatedAt))
    .limit(POOL_HISTORY_PAGE);

  const withdrawn = db
    .select({
      amount: withdrawals.amount,
      state: withdrawals.status,
      at: withdrawals.updatedAt,
      request: { status: requestJob.status, txHash: requestJob.txHash },
      execute: { status: executeJob.status, txHash: executeJob.txHash },
      cancel: { status: cancelJob.status, txHash: cancelJob.txHash },
    })
    .from(withdrawals)
    .leftJoin(requestJob, eq(requestJob.id, withdrawals.requestJobId))
    .leftJoin(executeJob, eq(executeJob.id, withdrawals.executeJobId))
    .leftJoin(cancelJob, eq(cancelJob.id, withdrawals.cancelJobId))
    .where(
      and(
        eq(withdrawals.koperasiId, koperasiId),
        inArray(withdrawals.status, Object.keys(WITHDRAWAL_STATUS)),
        olderThan(withdrawals.updatedAt),
      ),
    )
    .orderBy(desc(withdrawals.updatedAt))
    .limit(POOL_HISTORY_PAGE);

  const changed = db
    .select({
      kind: poolChanges.kind,
      state: poolChanges.status,
      at: poolChanges.updatedAt,
      propose: { status: proposeJob.status, txHash: proposeJob.txHash },
      execute: { status: executeJob.status, txHash: executeJob.txHash },
      cancel: { status: cancelJob.status, txHash: cancelJob.txHash },
    })
    .from(poolChanges)
    .leftJoin(proposeJob, eq(proposeJob.id, poolChanges.proposeJobId))
    .leftJoin(executeJob, eq(executeJob.id, poolChanges.executeJobId))
    .leftJoin(cancelJob, eq(cancelJob.id, poolChanges.cancelJobId))
    .where(
      and(
        eq(poolChanges.koperasiId, koperasiId),
        inArray(poolChanges.status, Object.keys(PROPOSAL_STATUS)),
        olderThan(poolChanges.updatedAt),
      ),
    )
    .orderBy(desc(poolChanges.updatedAt))
    .limit(POOL_HISTORY_PAGE);

  const recovered = db
    .select({
      state: poolRecoveries.status,
      at: poolRecoveries.updatedAt,
      proposedTx: poolRecoveries.txHash,
      execute: { status: executeJob.status, txHash: executeJob.txHash },
      cancel: { status: cancelJob.status, txHash: cancelJob.txHash },
    })
    .from(poolRecoveries)
    .leftJoin(executeJob, eq(executeJob.id, poolRecoveries.executeJobId))
    .leftJoin(cancelJob, eq(cancelJob.id, poolRecoveries.cancelJobId))
    .where(
      and(
        eq(poolRecoveries.koperasiId, koperasiId),
        inArray(poolRecoveries.status, Object.keys(PROPOSAL_STATUS)),
        olderThan(poolRecoveries.updatedAt),
      ),
    )
    .orderBy(desc(poolRecoveries.updatedAt))
    .limit(POOL_HISTORY_PAGE);

  const paused = db
    .select({
      action: poolPauseEvents.action,
      scope: poolPauseEvents.scope,
      at: poolPauseEvents.confirmedAt,
      txHash: poolPauseEvents.txHash,
    })
    .from(poolPauseEvents)
    .where(
      and(
        eq(poolPauseEvents.status, "confirmed"),
        isNotNull(poolPauseEvents.confirmedAt),
        or(
          eq(poolPauseEvents.koperasiId, koperasiId),
          isNull(poolPauseEvents.koperasiId),
        ),
        olderThan(poolPauseEvents.confirmedAt),
      ),
    )
    .orderBy(desc(poolPauseEvents.confirmedAt))
    .limit(POOL_HISTORY_PAGE);

  const [
    depositRows,
    disbursementRows,
    paymentRows,
    withdrawalRows,
    changeRows,
    recoveryRows,
    pauseRows,
  ] = await Promise.all([
    deposits,
    disbursements,
    payments,
    withdrawn,
    changed,
    recovered,
    paused,
  ]);

  const items: PoolHistoryItem[] = [];
  for (const row of depositRows) {
    if (!row.at) continue;
    const txHash = hashOf(row);
    items.push(
      item({
        kind: "deposit",
        amount: row.amount,
        status: "settled",
        at: row.at,
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of disbursementRows) {
    const txHash = hashOf(row);
    items.push(
      item({
        kind: "disbursement",
        amount: row.amount,
        status: "confirmed",
        at: row.at,
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of paymentRows) {
    const txHash = hashOf(row);
    items.push(
      item({
        kind: "repayment",
        amount: row.amount,
        status: "settled",
        at: row.at,
        detail: row.source === "qris_split" ? "qris" : "va",
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of withdrawalRows) {
    const status = WITHDRAWAL_STATUS[row.state];
    if (!status) continue;
    const job =
      status === "paid"
        ? row.execute
        : status === "cancelled"
          ? row.cancel
          : row.request;
    const txHash = hashOf(job);
    items.push(
      item({
        kind: "withdrawal",
        amount: row.amount,
        status,
        at: row.at,
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of changeRows) {
    const status = PROPOSAL_STATUS[row.state];
    if (!status) continue;
    const job =
      status === "executed"
        ? row.execute
        : status === "cancelled"
          ? row.cancel
          : row.propose;
    const txHash = hashOf(job);
    items.push(
      item({
        kind: "change",
        status,
        at: row.at,
        detail: row.kind,
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of recoveryRows) {
    const status = PROPOSAL_STATUS[row.state];
    if (!status) continue;
    const txHash =
      status === "executed"
        ? hashOf(row.execute)
        : status === "cancelled"
          ? hashOf(row.cancel)
          : (row.proposedTx ?? undefined);
    items.push(
      item({
        kind: "recovery",
        status,
        at: row.at,
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of pauseRows) {
    if (!row.at) continue;
    items.push(
      item({
        kind: row.action === "pause" ? "pause" : "unpause",
        status: "confirmed",
        at: row.at,
        detail: row.scope,
        ...(row.txHash ? { txHash: row.txHash } : {}),
      }),
    );
  }
  return items
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, POOL_HISTORY_PAGE);
}

/** The pool's latest reconciliation run and its open alarms; null before the first run. */
async function readReconciliation(
  db: Db,
  koperasiId: string,
): Promise<PoolReconciliation | null> {
  const [run] = await db
    .select()
    .from(reconciliationRuns)
    .where(eq(reconciliationRuns.koperasiId, koperasiId))
    .orderBy(desc(reconciliationRuns.simDay))
    .limit(1);
  if (!run) return null;
  const [open] = await db
    .select({ total: count() })
    .from(reconciliationAlarms)
    .where(
      and(
        eq(reconciliationAlarms.koperasiId, koperasiId),
        isNull(reconciliationAlarms.resolvedAt),
      ),
    );
  const details = run.details as { pendingJobs?: unknown } | null;
  return {
    status: run.status as PoolReconciliation["status"],
    simDay: run.simDay,
    differenceUnits: run.differenceUnits,
    pendingJobs:
      typeof details?.pendingJobs === "number" ? details.pendingJobs : 0,
    openAlarms: open?.total ?? 0,
  };
}
