import { mockIdrxAbi, toUnits } from "@lokartha/shared";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import type { Db } from "../db/client";
import { rowsOf } from "../db/rows";
import {
  fiatAccounts,
  fiatDeposits,
  koperasi,
  type RECONCILIATION_ALARM_KINDS,
  reconciliationAlarms,
  reconciliationRuns,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { DAY_MS } from "../util/time";
import { logFailure } from "./log-failure";
import { notifyPoolSigners } from "./notifier";

export type AlarmKind = (typeof RECONCILIATION_ALARM_KINDS)[number];
export type RunRow = typeof reconciliationRuns.$inferSelect;
export type AlarmRow = typeof reconciliationAlarms.$inferSelect;

/** What a day's reconciliation reads: the database, the chain, and the token the pools hold. */
export interface ReconcileDeps {
  db: Db;
  client: PublicClient;
  /** The `MockIDRX` whose balance the pools hold. */
  token: Address;
}

export interface Reconciled {
  run: RunRow;
  /** The alarms this run opened (not the ones already open). */
  opened: AlarmRow[];
  /** How many open alarms this run closed because their cause is gone. */
  resolved: number;
}

export interface ReconciledAll {
  runs: RunRow[];
  opened: AlarmRow[];
  /** Koperasi whose reconciliation failed (logged), and was left for the next run. */
  failed: string[];
}

/** What each alarm tells the signers, in plain Indonesian. It names no one and no amount. */
const ALARM_MESSAGES: Record<AlarmKind, string> = {
  escrow_mismatch:
    "Saldo pool dan rekening escrow tidak cocok. Tim Lokartha sedang memeriksa.",
  deposit_held:
    "Setoran sudah dicatat tetapi belum masuk ke pool lebih dari satu hari. Tim Lokartha sedang memeriksa.",
  qris_gap:
    "Potongan QRIS dan pembayaran yang masuk ke pool tidak cocok. Tim Lokartha sedang memeriksa.",
};

/** Closes an alarm a run found gone: no admin, and this note. */
const AUTO_NOTE = "auto";

const dayNumberOf = (day: string): number =>
  Math.floor(Date.parse(day) / DAY_MS);

/** Whole Rupiah of a sum the database returned as text. */
const rupiah = (value: unknown): number => Number(value ?? 0);

/**
 * The QRIS split of one koperasi on one simulated day, less what the pool got
 * (the day's splits that are settled or on their way to the pool) and what
 * was given back to the borrowers. Not zero when a split went missing.
 */
async function qrisGapOf(
  tx: Db,
  koperasiId: string,
  day: string,
): Promise<number> {
  const rows = rowsOf<{ split: string; repaid: string; refunded: string }>(
    await tx.execute(sql`
      select
        (select coalesce(sum(s.split), 0)
           from qris_sales s join applications a on a.id = s.application_id
          where a.koperasi_id = ${koperasiId} and s.sim_day = ${day}::date)::text as split,
        (select coalesce(sum(r.amount), 0)
           from repayments r join applications a on a.id = r.application_id
          where a.koperasi_id = ${koperasiId} and r.source = 'qris_split'
            and r.status in ('settled', 'minting')
            and r.sim_day = ${dayNumberOf(day)})::text as repaid,
        (select coalesce(sum(f.amount), 0)
           from fiat_ledger f
           join repayments r on r.id = f.repayment_id
           join applications a on a.id = r.application_id
          where a.koperasi_id = ${koperasiId} and f.kind = 'sales_refund'
            and r.sim_day = ${dayNumberOf(day)})::text as refunded
    `),
  );
  const [row] = rows;
  if (!row) throw new Error("the QRIS gap query returned no row");
  return rupiah(row.split) - rupiah(row.repaid) - rupiah(row.refunded);
}

/** Token units of the loans paid out whose tokens wait at the off-ramp for their burn, and of the withdrawals paying out. */
async function inFlightUnitsOf(tx: Db, koperasiId: string): Promise<bigint> {
  const [row] = rowsOf<{ loans: string; withdrawals: string }>(
    await tx.execute(sql`
      select
        (select coalesce(sum(t.principal), 0)
           from relayer_jobs j
           join applications a on a.id = j.application_id
           join loan_terms t on t.application_id = a.id
          where a.koperasi_id = ${koperasiId}
            and j.kind = 'disburse' and j.status = 'confirmed'
            and not exists (
              select 1 from relayer_jobs b
               where b.application_id = a.id and b.kind = 'burnFrom'
                 and b.status = 'confirmed'
            ))::text as loans,
        (select coalesce(sum(w.amount), 0)
           from withdrawals w
          where w.koperasi_id = ${koperasiId} and w.status = 'paying_out')::text as withdrawals
    `),
  );
  if (!row) throw new Error("the in-flight query returned no row");
  return toUnits(rupiah(row.loans)) + toUnits(rupiah(row.withdrawals));
}

interface Findings {
  escrowRupiah: number;
  inFlightUnits: bigint;
  /** Pending deposits older than a simulated day. */
  held: { id: string; amount: number }[];
  qrisGap: number;
  /** Open alarms that a later run may close. */
  open: AlarmRow[];
  /** Whether each open `qris_gap` alarm's own day is still short, by that day. */
  qrisGapOfOpenDays: Map<string, number>;
  /** The status of each deposit an open `deposit_held` alarm names. */
  depositStatuses: Map<string, string>;
}

/** Reads, in one snapshot, what the database holds about a koperasi's escrow, deposits and QRIS splits. */
async function readFindings(
  db: Db,
  koperasiId: string,
  simDay: string,
): Promise<Findings> {
  const heldBefore = new Date(Date.parse(simDay) - DAY_MS);
  return db.transaction(
    async (tx) => {
      const [escrow] = await tx
        .select({ balance: fiatAccounts.balance })
        .from(fiatAccounts)
        .where(
          and(
            eq(fiatAccounts.ownerKind, "koperasi_escrow"),
            eq(fiatAccounts.koperasiId, koperasiId),
          ),
        );
      const held = await tx
        .select({ id: fiatDeposits.id, amount: fiatDeposits.amount })
        .from(fiatDeposits)
        .where(
          and(
            eq(fiatDeposits.koperasiId, koperasiId),
            eq(fiatDeposits.status, "pending"),
            sql`${fiatDeposits.createdAt} < ${heldBefore.toISOString()}::timestamptz`,
          ),
        )
        .orderBy(asc(fiatDeposits.createdAt), asc(fiatDeposits.id));
      const open = await tx
        .select()
        .from(reconciliationAlarms)
        .where(
          and(
            eq(reconciliationAlarms.koperasiId, koperasiId),
            isNull(reconciliationAlarms.resolvedAt),
          ),
        );
      const qrisGapOfOpenDays = new Map<string, number>();
      for (const alarm of open) {
        if (alarm.kind === "qris_gap" && alarm.dedupeKey !== simDay) {
          qrisGapOfOpenDays.set(
            alarm.dedupeKey,
            await qrisGapOf(tx, koperasiId, alarm.dedupeKey),
          );
        }
      }
      const depositIds = open
        .filter((alarm) => alarm.kind === "deposit_held")
        .map((alarm) => alarm.dedupeKey);
      const depositStatuses = new Map<string, string>();
      if (depositIds.length > 0) {
        const rows = await tx
          .select({ id: fiatDeposits.id, status: fiatDeposits.status })
          .from(fiatDeposits)
          .where(inArray(fiatDeposits.id, depositIds));
        for (const row of rows) depositStatuses.set(row.id, row.status);
      }
      return {
        escrowRupiah: escrow?.balance ?? 0,
        inFlightUnits: await inFlightUnitsOf(tx, koperasiId),
        held,
        qrisGap: await qrisGapOf(tx, koperasiId, simDay),
        open,
        qrisGapOfOpenDays,
        depositStatuses,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

/**
 * Reconciles one koperasi's pool for one simulated day (`YYYY-MM-DD`), and
 * writes what it finds. It only reads: no balance is ever corrected.
 *
 * - Balance: the pool's token balance, read at one block, plus the tokens that
 *   left the pool but are not burned yet (a disbursement or a withdrawal whose
 *   burn the bridge has not confirmed) must equal the escrow account in token
 *   units. Otherwise `escrow_mismatch`.
 * - Held deposits: a deposit still `pending` from before the start of the
 *   previous simulated day is `deposit_held`, one alarm for each deposit.
 * - QRIS: the day's splits against the splits the pool took (settled or on
 *   their way) and the ones given back. Otherwise `qris_gap`, for that day.
 *
 * The day's row is made once and updated by a run of the same day. An alarm
 * that is open already is not opened again; one whose cause is gone is closed
 * (note `auto`), and a new alarm tells the koperasi's signers once.
 *
 * 404 for an unknown koperasi, 409 `POOL_NOT_READY` while it has no pool.
 */
export async function reconcileKoperasi(
  deps: ReconcileDeps,
  koperasiId: string,
  simDay: string,
): Promise<Reconciled> {
  const { db, client, token } = deps;
  const [row] = await db
    .select({ pool: koperasi.poolAddress })
    .from(koperasi)
    .where(eq(koperasi.id, koperasiId));
  if (!row) throw new NotFound();
  if (!row.pool) throw new ApiError(409, "POOL_NOT_READY");

  // One block for the balance; the database is read in one snapshot just after.
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  const poolUnits = await client.readContract({
    address: token,
    abi: mockIdrxAbi,
    functionName: "balanceOf",
    args: [getAddress(row.pool)],
    blockNumber,
  });
  const found = await readFindings(db, koperasiId, simDay);

  const escrowUnits = toUnits(found.escrowRupiah);
  const differenceUnits = escrowUnits - poolUnits - found.inFlightUnits;
  const qrisGapUnits = toUnits(found.qrisGap);
  const escrowOk = differenceUnits === 0n;
  const ok = escrowOk && found.held.length === 0 && found.qrisGap === 0;

  return db.transaction(async (tx) => {
    const figures = {
      status: ok ? ("ok" as const) : ("mismatch" as const),
      poolUnits: poolUnits.toString(),
      inFlightUnits: found.inFlightUnits.toString(),
      escrowUnits: escrowUnits.toString(),
      differenceUnits: differenceUnits.toString(),
      heldDeposits: found.held.length,
      qrisGapUnits: qrisGapUnits.toString(),
      details: {
        blockNumber: blockNumber.toString(),
        heldDepositIds: found.held.map((deposit) => deposit.id),
      },
      updatedAt: sql`now()`,
    };
    const [run] = await tx
      .insert(reconciliationRuns)
      .values({ koperasiId, simDay, ...figures })
      .onConflictDoUpdate({
        target: [reconciliationRuns.koperasiId, reconciliationRuns.simDay],
        set: figures,
      })
      .returning();
    if (!run) throw new Error("reconciliation run upsert returned no row");

    const drafts: {
      kind: AlarmKind;
      dedupeKey: string;
      amount: number;
      details: Record<string, string | number>;
    }[] = [];
    if (!escrowOk) {
      const gap = differenceUnits < 0n ? -differenceUnits : differenceUnits;
      drafts.push({
        kind: "escrow_mismatch",
        dedupeKey: "escrow",
        // Rounded up: a difference is never shown as nothing.
        amount: Number((gap + 99n) / 100n),
        details: {
          poolUnits: poolUnits.toString(),
          inFlightUnits: found.inFlightUnits.toString(),
          escrowUnits: escrowUnits.toString(),
          differenceUnits: differenceUnits.toString(),
          blockNumber: blockNumber.toString(),
        },
      });
    }
    for (const deposit of found.held) {
      drafts.push({
        kind: "deposit_held",
        dedupeKey: deposit.id,
        amount: deposit.amount,
        details: { depositId: deposit.id },
      });
    }
    if (found.qrisGap !== 0) {
      drafts.push({
        kind: "qris_gap",
        dedupeKey: simDay,
        amount: Math.abs(found.qrisGap),
        details: { simDay, gapUnits: qrisGapUnits.toString() },
      });
    }

    const opened: AlarmRow[] = [];
    for (const draft of drafts) {
      const [alarm] = await tx
        .insert(reconciliationAlarms)
        .values({ koperasiId, runId: run.id, ...draft })
        .onConflictDoNothing({
          target: [
            reconciliationAlarms.koperasiId,
            reconciliationAlarms.kind,
            reconciliationAlarms.dedupeKey,
          ],
          where: isNull(reconciliationAlarms.resolvedAt),
        })
        .returning();
      if (alarm) opened.push(alarm);
    }
    for (const alarm of opened) {
      await notifyPoolSigners(tx, {
        koperasiId,
        kind: "reconciliation_alarm",
        subjectId: alarm.id,
        simDay,
        message: ALARM_MESSAGES[alarm.kind as AlarmKind],
        payload: { amount: alarm.amount },
      });
    }

    // What an open alarm named is gone: the balances agree again, the deposit
    // is no longer pending, the day's splits add up.
    const gone = found.open
      .filter((alarm) => {
        if (alarm.kind === "escrow_mismatch") return escrowOk;
        if (alarm.kind === "deposit_held") {
          const status = found.depositStatuses.get(alarm.dedupeKey);
          return status !== undefined && status !== "pending";
        }
        const gap =
          alarm.dedupeKey === simDay
            ? found.qrisGap
            : found.qrisGapOfOpenDays.get(alarm.dedupeKey);
        return gap === 0;
      })
      .map((alarm) => alarm.id);
    let resolved = 0;
    if (gone.length > 0) {
      const closed = await tx
        .update(reconciliationAlarms)
        .set({ resolvedAt: sql`now()`, resolvedBy: null, note: AUTO_NOTE })
        .where(
          and(
            inArray(reconciliationAlarms.id, gone),
            isNull(reconciliationAlarms.resolvedAt),
          ),
        )
        .returning({ id: reconciliationAlarms.id });
      resolved = closed.length;
    }
    return { run, opened, resolved };
  });
}

/**
 * Reconciles every koperasi that has a pool, one after the other, for `simDay`.
 * A koperasi whose reconciliation fails is logged and left for the next run:
 * the others go on.
 */
export async function reconcileAll(
  deps: ReconcileDeps,
  simDay: string,
): Promise<ReconciledAll> {
  const pools = await deps.db
    .select({ id: koperasi.id })
    .from(koperasi)
    .where(isNotNull(koperasi.poolAddress))
    .orderBy(asc(koperasi.id));
  const result: ReconciledAll = { runs: [], opened: [], failed: [] };
  for (const { id } of pools) {
    try {
      const done = await reconcileKoperasi(deps, id, simDay);
      result.runs.push(done.run);
      result.opened.push(...done.opened);
    } catch (error) {
      logFailure("reconcile_failed", { kind: "koperasi", id }, error);
      result.failed.push(id);
    }
  }
  return result;
}
