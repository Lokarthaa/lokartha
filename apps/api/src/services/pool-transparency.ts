import {
  CHANGE_KINDS,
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
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import { type Address, getAddress, type PublicClient } from "viem";
import { z } from "zod";
import { loanIdOf } from "../chain/ids";
import type { Db } from "../db/client";
import {
  applications,
  fiatDeposits,
  koperasi,
  loanTerms,
  poolChanges,
  poolPauseEvents,
  poolProvisioning,
  poolRecoveries,
  reconciliationAlarms,
  reconciliationRuns,
  relayerJobs,
  repayments,
  withdrawals,
} from "../db/schema";
import { InvalidRequest } from "../errors";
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
  before: Place | undefined,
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
  const [chainLoans, counters, page, reconciliation] = await Promise.all([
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
  // Interest is what was paid beyond the principal repaid, all of it the
  // pool's: the API only lets a pool's parameters be set with a service fee of
  // 0 (`SetParams` pins `serviceFeeBps` to 0), so there is no fee to take out.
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
    history: page.history,
    nextCursor: page.nextCursor,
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

/** What a change or a recovery that was on chain is called, by its status, whatever became of it since. */
const PROPOSAL_STATUS: Readonly<
  Record<
    string,
    "proposed" | "executed" | "cancelled" | "superseded" | "rejected"
  >
> = {
  pending: "proposed",
  executing: "proposed",
  cancelling: "proposed",
  executed: "executed",
  cancelled: "cancelled",
  superseded: "superseded",
  rejected: "rejected",
};

/**
 * The place of an event in the history: the time on the database's clock (to
 * the millisecond, which is what a page can name), the kind it comes from
 * and its id in that kind's table. Events are ordered by time, newest first,
 * then by kind, then by id, so two events of the same millisecond still have
 * one order and a page never cuts between them unseen.
 */
export interface Place {
  atMs: number;
  kind: number;
  id: string | null;
}

/** The kinds' order within the same instant, as `Place.kind`. */
const KIND = {
  deposit: 0,
  disbursement: 1,
  repayment: 2,
  withdrawal: 3,
  change: 4,
  recovery: 5,
  pause: 6,
} as const;

/** The `kind` of a place named by a bare time: nothing at that very millisecond comes after it. */
const AFTER_ALL_KINDS = 7;

/** The latest time a JavaScript `Date` can hold: a later cursor would not parse. */
const MAX_DATE_MS = 8_640_000_000_000_000;

const PlaceSchema = z.tuple([
  z.number().int().nonnegative().max(MAX_DATE_MS),
  z.number().int().min(0).max(AFTER_ALL_KINDS),
  z.uuid().nullable(),
]);

const encodePlace = (place: Place): string =>
  Buffer.from(JSON.stringify([place.atMs, place.kind, place.id])).toString(
    "base64url",
  );

/**
 * The place a `before` names: the `nextCursor` of an earlier page, or a time
 * (ISO 8601) for everything strictly older. Anything else is a 400.
 */
export function parseBefore(raw: string): Place {
  if (z.iso.datetime().safeParse(raw).success) {
    return { atMs: Date.parse(raw), kind: AFTER_ALL_KINDS, id: null };
  }
  try {
    const parsed = PlaceSchema.safeParse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );
    if (parsed.success) {
      const [atMs, kind, id] = parsed.data;
      return { atMs, kind, id };
    }
  } catch {
    // Not a cursor: the same answer as any other bad value.
  }
  throw new InvalidRequest();
}

/** A timestamp to the millisecond, as the places are. */
const msOf = (column: AnyPgColumn): SQL =>
  sql`date_trunc('milliseconds', ${column})`;

/** The rows of `kind` that come after `place` in the order of the history. */
function after(
  place: Place | undefined,
  kind: number,
  at: AnyPgColumn,
  id: AnyPgColumn,
): SQL | undefined {
  if (!place) return undefined;
  const when = sql`${new Date(place.atMs).toISOString()}::timestamptz`;
  if (kind > place.kind) return sql`${msOf(at)} <= ${when}`;
  if (kind === place.kind && place.id !== null) {
    return sql`(${msOf(at)} < ${when} or (${msOf(at)} = ${when} and ${id} < ${place.id}::uuid))`;
  }
  return sql`${msOf(at)} < ${when}`;
}

/** One event on its way into the history, with the place it is ordered by. */
interface Entry {
  atMs: number;
  kind: number;
  id: string;
  item: PoolHistoryItem;
}

const entry = (
  kind: number,
  id: string,
  at: Date,
  fields: Omit<PoolHistoryItem, "at">,
): Entry => ({
  atMs: at.getTime(),
  kind,
  id,
  item: { ...fields, at: at.toISOString() },
});

/** Newest first, then by kind, then by id: the order `after` seeks in (ids compare as the database compares them, as lowercase hex). */
const byPlace = (a: Entry, b: Entry): number =>
  b.atMs - a.atMs ||
  a.kind - b.kind ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * The newest events of a pool, all on one timeline (the database's clock; the
 * simulated clock moves the app's time but not the order things happened in):
 * each kind is read newest first with its own limit, and the lot is merged, so
 * a page never holds more than the page size and never skips an event inside
 * it. Only events the chain confirmed are listed, with the hash of that
 * transaction. A change or a recovery that was on chain stays, with how it
 * ended. `nextCursor` names the place after the last event, when there may be
 * more.
 */
async function readHistory(
  db: Db,
  koperasiId: string,
  before: Place | undefined,
): Promise<{ history: PoolHistoryItem[]; nextCursor: string | null }> {
  const requestJob = alias(relayerJobs, "request_job");
  const executeJob = alias(relayerJobs, "execute_job");
  const cancelJob = alias(relayerJobs, "cancel_job");
  const proposeJob = alias(relayerJobs, "propose_job");

  // A global pause from before the pool existed is not the pool's history.
  const [born] = await db
    .select({
      created: koperasi.createdAt,
      provisioned: poolProvisioning.createdAt,
    })
    .from(koperasi)
    .leftJoin(poolProvisioning, eq(poolProvisioning.koperasiId, koperasi.id))
    .where(eq(koperasi.id, koperasiId));
  const since = born ? (born.provisioned ?? born.created) : new Date(0);

  const deposits = db
    .select({
      id: fiatDeposits.id,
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
        after(before, KIND.deposit, fiatDeposits.settledAt, fiatDeposits.id),
      ),
    )
    .orderBy(desc(msOf(fiatDeposits.settledAt)), desc(fiatDeposits.id))
    .limit(POOL_HISTORY_PAGE);

  const disbursements = db
    .select({
      id: relayerJobs.id,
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
        after(before, KIND.disbursement, relayerJobs.updatedAt, relayerJobs.id),
      ),
    )
    .orderBy(desc(msOf(relayerJobs.updatedAt)), desc(relayerJobs.id))
    .limit(POOL_HISTORY_PAGE);

  const payments = db
    .select({
      id: repayments.id,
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
        after(before, KIND.repayment, relayerJobs.updatedAt, repayments.id),
      ),
    )
    .orderBy(desc(msOf(relayerJobs.updatedAt)), desc(repayments.id))
    .limit(POOL_HISTORY_PAGE);

  const withdrawn = db
    .select({
      id: withdrawals.id,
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
        after(before, KIND.withdrawal, withdrawals.updatedAt, withdrawals.id),
      ),
    )
    .orderBy(desc(msOf(withdrawals.updatedAt)), desc(withdrawals.id))
    .limit(POOL_HISTORY_PAGE);

  // A change is on chain from the moment the governance named it.
  const changed = db
    .select({
      id: poolChanges.id,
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
        isNotNull(poolChanges.changeId),
        inArray(poolChanges.status, Object.keys(PROPOSAL_STATUS)),
        after(before, KIND.change, poolChanges.updatedAt, poolChanges.id),
      ),
    )
    .orderBy(desc(msOf(poolChanges.updatedAt)), desc(poolChanges.id))
    .limit(POOL_HISTORY_PAGE);

  // A recovery is on chain from the moment the governance named it.
  const recovered = db
    .select({
      id: poolRecoveries.id,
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
        isNotNull(poolRecoveries.recoveryId),
        inArray(poolRecoveries.status, Object.keys(PROPOSAL_STATUS)),
        after(
          before,
          KIND.recovery,
          poolRecoveries.updatedAt,
          poolRecoveries.id,
        ),
      ),
    )
    .orderBy(desc(msOf(poolRecoveries.updatedAt)), desc(poolRecoveries.id))
    .limit(POOL_HISTORY_PAGE);

  const paused = db
    .select({
      id: poolPauseEvents.id,
      action: poolPauseEvents.action,
      scope: poolPauseEvents.scope,
      at: poolPauseEvents.recordedAt,
      txHash: poolPauseEvents.txHash,
    })
    .from(poolPauseEvents)
    .where(
      and(
        eq(poolPauseEvents.status, "confirmed"),
        isNotNull(poolPauseEvents.recordedAt),
        or(
          eq(poolPauseEvents.koperasiId, koperasiId),
          and(
            isNull(poolPauseEvents.koperasiId),
            gte(poolPauseEvents.recordedAt, since),
          ),
        ),
        after(
          before,
          KIND.pause,
          poolPauseEvents.recordedAt,
          poolPauseEvents.id,
        ),
      ),
    )
    .orderBy(desc(msOf(poolPauseEvents.recordedAt)), desc(poolPauseEvents.id))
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

  const entries: Entry[] = [];
  for (const row of depositRows) {
    if (!row.at) continue;
    const txHash = hashOf(row);
    entries.push(
      entry(KIND.deposit, row.id, row.at, {
        kind: "deposit",
        amount: row.amount,
        status: "settled",
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of disbursementRows) {
    const txHash = hashOf(row);
    entries.push(
      entry(KIND.disbursement, row.id, row.at, {
        kind: "disbursement",
        amount: row.amount,
        status: "confirmed",
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of paymentRows) {
    const txHash = hashOf(row);
    entries.push(
      entry(KIND.repayment, row.id, row.at, {
        kind: "repayment",
        amount: row.amount,
        status: "settled",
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
    entries.push(
      entry(KIND.withdrawal, row.id, row.at, {
        kind: "withdrawal",
        amount: row.amount,
        status,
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
    const detail = CHANGE_KINDS.find((kind) => kind === row.kind);
    entries.push(
      entry(KIND.change, row.id, row.at, {
        kind: "change",
        status,
        ...(detail ? { detail } : {}),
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
    entries.push(
      entry(KIND.recovery, row.id, row.at, {
        kind: "recovery",
        status,
        ...(txHash ? { txHash } : {}),
      }),
    );
  }
  for (const row of pauseRows) {
    if (!row.at) continue;
    entries.push(
      entry(KIND.pause, row.id, row.at, {
        kind: row.action === "pause" ? "pause" : "unpause",
        status: "confirmed",
        detail: row.scope === "global" ? "global" : "pool",
        ...(row.txHash ? { txHash: row.txHash } : {}),
      }),
    );
  }

  entries.sort(byPlace);
  const page = entries.slice(0, POOL_HISTORY_PAGE);
  // A kind that filled its own limit may hold more than it showed.
  const more =
    entries.length > POOL_HISTORY_PAGE ||
    [
      depositRows,
      disbursementRows,
      paymentRows,
      withdrawalRows,
      changeRows,
      recoveryRows,
      pauseRows,
    ].some((rows) => rows.length >= POOL_HISTORY_PAGE);
  const last = page.at(-1);
  return {
    history: page.map((e) => e.item),
    nextCursor:
      more && last
        ? encodePlace({ atMs: last.atMs, kind: last.kind, id: last.id })
        : null,
  };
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
