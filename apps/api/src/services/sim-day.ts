import { fromUnits, koperasiPoolAbi } from "@lokartha/shared";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { type Address, getAddress, type PublicClient } from "viem";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import {
  applications,
  fiatLedger,
  koperasi,
  qrisSales,
  relayerJobs,
  repayments,
} from "../db/schema";
import { postEntry } from "../fiat/ledger";
import { DAY_MS } from "../util/time";
import { runCollections } from "./collections";
import { sweepDeadlines } from "./deadline-sweeper";
import { logFailure } from "./log-failure";
import { qrisSalesFor, splitCut, weekShortfall } from "./qris-split";
import { reconcileAll } from "./reconciliation";
import {
  inFlightAmount,
  LIVE_CHAIN_STATUSES,
  lockBorrowerAccount,
  PAYABLE_CHAIN_STATUSES,
  queueRepayment,
  rejectReverted,
} from "./repayments";

/** The applications whose loans are out. The chain has the last word on each. */
const OUTSTANDING_STATUSES = [
  "active",
  "restructured",
  "defaulted",
  "written_off",
] as const;

export interface SimDayDeps {
  db: Db;
  client: PublicClient;
  /** The simulated clock: its UTC date is the simulated day. */
  clock: Clock;
  /** The `MockIDRX` the splits are minted with. */
  token: Address;
}

export interface SimDayResult {
  /** The simulated day that ran, `YYYY-MM-DD` (UTC). */
  day: string;
  /** Loans whose sales were recorded by this run (none that already had the day's). */
  loans: number;
  /** Splits queued for the pool, including the ones that took over from a rejected split. */
  repaymentsQueued: number;
  /** Rupiah credited to the borrowers' accounts as `sales_income`. */
  incomeCredited: number;
  /** Rupiah given back to the borrowers as `sales_refund`, for splits the chain rejected. */
  refunded: number;
  /** Collection cases opened, or moved to another stage or day count. */
  casesUpdated: number;
  /** Notifications written to the outbox (none that were already there). */
  notificationsWritten: number;
  /** Applications whose day failed and was left for the next run. */
  failed: string[];
  /** Koperasi whose pool was reconciled at the end of the day (see `reconcileAll`). */
  reconciled: number;
  /** Reconciliation alarms this run opened. */
  alarmsOpened: number;
  /** Koperasi whose reconciliation failed and was left for the next run. */
  reconcileFailed: string[];
}

interface LoanOutcome {
  loans: number;
  queued: number;
  income: number;
  refunded: number;
}

const NOTHING: LoanOutcome = { loans: 0, queued: 0, income: 0, refunded: 0 };

/**
 * Runs one simulated day, the one the clock is on, for every loan that is out.
 * Each loan sells its day's QRIS sales (a synthetic, deterministic amount) and
 * the day is booked in a transaction of its own: the sales are recorded, the
 * share the koperasi collects is queued as a `mintToPool(Repayment)`, and the
 * rest is credited to the borrower's Rupiah account as `sales_income`. Only a
 * loan the chain says is Active or Restructured is collected from, and never
 * more than the week's shortfall nor what the loan still owes (what is already
 * on its way counts as paid); a Defaulted or WrittenOff loan keeps all of it.
 *
 * A split the chain rejected (its mint reverted) is settled on the next run,
 * whether or not that run books a day for the loan: it is queued again for as
 * much as the loan still takes, and what it no longer takes goes back to the
 * borrower as `sales_refund`.
 *
 * After the sales, every loan's collection case is brought up to the day (see
 * `runCollections`), in a transaction of its own.
 *
 * Last, every koperasi with a pool is reconciled for the day (see
 * `reconcileAll`).
 *
 * Running the same day again records nothing and changes nothing (the day's
 * reconciliation is brought up to date). A loan whose
 * day fails is logged and left for the next run; the others go on.
 */
export async function runSimDay(deps: SimDayDeps): Promise<SimDayResult> {
  const { db, client, clock, token } = deps;
  const dayNumber = Math.floor(clock.nowMs() / DAY_MS);
  const day = new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);

  const outstanding = await db
    .select({
      id: applications.id,
      status: applications.status,
      borrowerId: applications.borrowerId,
      applicationRef: applications.applicationRef,
      pool: koperasi.poolAddress,
      splitBps: koperasi.qrisSplitBps,
    })
    .from(applications)
    .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
    .where(
      and(
        isNotNull(koperasi.poolAddress),
        or(
          inArray(applications.status, OUTSTANDING_STATUSES),
          // A loan that is paid off sells nothing; it is looked at only while
          // a rejected split of it still has to be settled.
          and(eq(applications.status, "repaid"), owesRefund(applications.id)),
        ),
      ),
    )
    .orderBy(asc(applications.id));

  let chainNowS: bigint | undefined;
  const chainNow = async (): Promise<bigint> => {
    chainNowS ??= (await client.getBlock({ blockTag: "latest" })).timestamp;
    return chainNowS;
  };

  const result: SimDayResult = {
    day,
    loans: 0,
    repaymentsQueued: 0,
    incomeCredited: 0,
    refunded: 0,
    casesUpdated: 0,
    notificationsWritten: 0,
    failed: [],
    reconciled: 0,
    alarmsOpened: 0,
    reconcileFailed: [],
  };
  for (const loan of outstanding) {
    if (!loan.pool) continue;
    const pool = getAddress(loan.pool);
    const loanId = loanIdOf(loan.applicationRef);
    const application = { id: loan.id, applicationRef: loan.applicationRef };

    /**
     * What the loan takes now. Under the borrower's lock, which every payment
     * of the borrower takes, so a split and a manual payment never count the
     * same owed amount twice. What is on its way is read before the chain,
     * like a manual payment does: a payment that confirms in between is then
     * counted twice (the split is smaller), never missed (the loan paid past
     * what it owes).
     */
    const openRoom = async (tx: Db) => {
      await lockBorrowerAccount(tx, loan.borrowerId);
      await rejectReverted(tx, loan.borrowerId);
      return async () => {
        let onItsWay = await inFlightAmount(tx, loan.id);
        const onChain = await client.readContract({
          address: pool,
          abi: koperasiPoolAbi,
          functionName: "getLoan",
          args: [loanId],
        });
        const live = LIVE_CHAIN_STATUSES.includes(onChain.status);
        return {
          status: onChain.status,
          live,
          /** The week's shortfall and what the loan owes, less what is on its way. */
          room: async (): Promise<{ shortfall: number; due: number }> => ({
            shortfall: live
              ? weekShortfall(onChain, await chainNow()) - onItsWay
              : 0,
            due: live
              ? fromUnits(onChain.totalDue - onChain.paid) - onItsWay
              : 0,
          }),
          queued: (amount: number): void => {
            onItsWay += amount;
          },
        };
      };
    };

    // The rejected splits are settled apart from the day's sales: a failure
    // here is retried by the next run and does not stop the day.
    try {
      const settled = await db.transaction(async (tx) => {
        const read = await openRoom(tx);
        const rejected = await rejectedSplits(tx, loan.id);
        const outcome: LoanOutcome = { ...NOTHING };
        if (rejected.length === 0) return outcome;
        const chain = await read();
        for (const split of rejected) {
          const { shortfall, due } = await chain.room();
          const again = Math.max(0, Math.min(split.amount, shortfall, due));
          if (again > 0) {
            await queueRepayment(tx, {
              application,
              pool,
              token,
              amount: again,
              origin: { source: "qris_split", simDay: split.simDay },
            });
            chain.queued(again);
            outcome.queued += 1;
          }
          if (split.amount > again) {
            await postEntry(tx, {
              owner: { kind: "borrower", borrowerId: loan.borrowerId },
              kind: "sales_refund",
              amount: split.amount - again,
              repaymentId: split.id,
              idempotencyKey: `sales-refund:${split.id}`,
            });
            outcome.refunded += split.amount - again;
          }
        }
        return outcome;
      });
      result.repaymentsQueued += settled.queued;
      result.refunded += settled.refunded;
    } catch (error) {
      logFailure("sim_day_refund_failed", { kind: "loan", id: loan.id }, error);
    }

    if (loan.status === "repaid") continue;
    try {
      const sold = await db.transaction(async (tx) => {
        const read = await openRoom(tx);
        const [booked] = await tx
          .select({ id: qrisSales.id })
          .from(qrisSales)
          .where(
            and(
              eq(qrisSales.applicationId, loan.id),
              eq(qrisSales.simDay, day),
            ),
          );
        if (booked) return NOTHING;
        const chain = await read();
        // A loan the chain has closed (or never opened) sells nothing here.
        if (!PAYABLE_CHAIN_STATUSES.includes(chain.status)) return NOTHING;

        const gross = qrisSalesFor(loanId, day);
        const { shortfall, due } = await chain.room();
        const cut = chain.live
          ? splitCut({ gross, bps: loan.splitBps, shortfall, due })
          : 0;
        const income = gross - cut;
        const [sales] = await tx
          .insert(qrisSales)
          .values({
            applicationId: loan.id,
            simDay: day,
            gross,
            split: cut,
            income,
          })
          .returning({ id: qrisSales.id });
        if (!sales) throw new Error("qris sales insert returned no row");
        if (income > 0) {
          await postEntry(tx, {
            owner: { kind: "borrower", borrowerId: loan.borrowerId },
            kind: "sales_income",
            amount: income,
            qrisSalesId: sales.id,
            idempotencyKey: `sales-income:${sales.id}`,
          });
        }
        if (cut > 0) {
          await queueRepayment(tx, {
            application,
            pool,
            token,
            amount: cut,
            origin: { source: "qris_split", simDay: dayNumber },
          });
        }
        return { ...NOTHING, loans: 1, queued: cut > 0 ? 1 : 0, income };
      });
      result.loans += sold.loans;
      result.repaymentsQueued += sold.queued;
      result.incomeCredited += sold.income;
    } catch (error) {
      logFailure("sim_day_loan_failed", { kind: "loan", id: loan.id }, error);
      result.failed.push(loan.id);
    }
  }

  const collections = await runCollections({ db, client }, { day, dayNumber });
  result.casesUpdated = collections.casesUpdated;
  result.notificationsWritten = collections.notificationsWritten;
  for (const id of collections.failed) {
    if (!result.failed.includes(id)) result.failed.push(id);
  }
  // The day moved the clocks on: queue the delays that ran out with it.
  await sweepDeadlines({ db, client, clock });
  // The books are checked last, with everything the day queued and collected.
  // A koperasi that cannot be reconciled is logged and does not stop the day.
  try {
    const reconciled = await reconcileAll({ db, client, token, clock }, day);
    result.reconciled = reconciled.runs.length;
    result.alarmsOpened = reconciled.opened.length;
    result.reconcileFailed = reconciled.failed;
  } catch (error) {
    // The koperasi could not even be listed.
    logFailure("reconcile_failed", { kind: "koperasi", id: "all" }, error);
  }
  return result;
}

/**
 * True for an application with a QRIS split that still has to be settled, the
 * same one `rejectedSplits` finds: the last split of its day, whose mint
 * reverted (rejected, or not marked yet), with no live split of the day and no
 * refund citing it.
 */
const owesRefund = (applicationId: PgColumn): SQL => sql`exists (
  select 1
  from ${repayments} r
  join ${relayerJobs} j on j.id = r.relayer_job_id
  where r.application_id = ${applicationId}
    and r.source = 'qris_split'
    and j.status = 'reverted'
    and r.status in ('rejected', 'minting')
    and not exists (
      select 1
      from ${repayments} l
      left join ${relayerJobs} lj on lj.id = l.relayer_job_id
      where l.application_id = r.application_id
        and l.source = 'qris_split'
        and l.sim_day = r.sim_day
        and l.id <> r.id
        and (
          l.created_at > r.created_at
          or (
            l.status <> 'rejected'
            and not (l.status = 'minting' and lj.status = 'reverted')
          )
        )
    )
    and not exists (
      select 1 from ${fiatLedger} f where f.repayment_id = r.id
    )
)`;

/**
 * The splits of a loan the chain rejected that nothing has taken over from:
 * for each simulated day, the last split is rejected, no split of the day is
 * live, and it was not refunded yet.
 */
async function rejectedSplits(
  tx: Db,
  applicationId: string,
): Promise<{ id: string; simDay: number; amount: number }[]> {
  const rows = await tx
    .select({
      id: repayments.id,
      simDay: repayments.simDay,
      amount: repayments.amount,
      status: repayments.status,
    })
    .from(repayments)
    .where(
      and(
        eq(repayments.applicationId, applicationId),
        eq(repayments.source, "qris_split"),
      ),
    )
    .orderBy(asc(repayments.simDay), desc(repayments.createdAt));
  const lastOfDay = new Map<number, (typeof rows)[number]>();
  const live = new Set<number>();
  for (const row of rows) {
    if (row.simDay === null) continue;
    if (row.status !== "rejected") live.add(row.simDay);
    if (!lastOfDay.has(row.simDay)) lastOfDay.set(row.simDay, row);
  }
  if (lastOfDay.size === 0) return [];
  const refunded = new Set(
    (
      await tx
        .select({ repaymentId: fiatLedger.repaymentId })
        .from(fiatLedger)
        .where(
          inArray(
            fiatLedger.repaymentId,
            [...lastOfDay.values()].map((row) => row.id),
          ),
        )
    ).map((row) => row.repaymentId),
  );
  return [...lastOfDay.values()].flatMap((row) =>
    row.simDay !== null && !live.has(row.simDay) && !refunded.has(row.id)
      ? [{ id: row.id, simDay: row.simDay, amount: row.amount }]
      : [],
  );
}
