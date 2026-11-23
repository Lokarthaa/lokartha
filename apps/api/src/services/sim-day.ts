import { fromUnits, koperasiPoolAbi } from "@lokartha/shared";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { applications, koperasi, qrisSales } from "../db/schema";
import { postEntry } from "../fiat/ledger";
import { qrisSalesFor, splitCut, weekShortfall } from "./qris-split";
import {
  inFlightAmount,
  LIVE_CHAIN_STATUSES,
  lockBorrowerAccount,
  PAYABLE_CHAIN_STATUSES,
  queueRepayment,
  rejectReverted,
} from "./repayments";

const DAY_MS = 86_400_000;

/**
 * The applications whose loans are out: those the API has paid out and the
 * chain has not closed. The chain has the last word on each (see below).
 */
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
  /** Splits queued for the pool. */
  repaymentsQueued: number;
  /** Rupiah credited to the borrowers' accounts as `sales_income`. */
  incomeCredited: number;
}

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
 * Running the same day again records nothing and changes nothing.
 */
export async function runSimDay(deps: SimDayDeps): Promise<SimDayResult> {
  const { db, client, clock, token } = deps;
  const now = clock.nowMs();
  const dayNumber = Math.floor(now / DAY_MS);
  const day = new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);

  const outstanding = await db
    .select({
      id: applications.id,
      borrowerId: applications.borrowerId,
      applicationRef: applications.applicationRef,
      pool: koperasi.poolAddress,
      splitBps: koperasi.qrisSplitBps,
    })
    .from(applications)
    .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
    .where(
      and(
        inArray(applications.status, OUTSTANDING_STATUSES),
        isNotNull(koperasi.poolAddress),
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
  };
  for (const loan of outstanding) {
    if (!loan.pool) continue;
    const pool = getAddress(loan.pool);
    const loanId = loanIdOf(loan.applicationRef);
    await db.transaction(async (tx) => {
      // The lock every payment of the borrower takes, so a split and a manual
      // payment never count the same owed amount twice.
      await lockBorrowerAccount(tx, loan.borrowerId);
      const [booked] = await tx
        .select({ id: qrisSales.id })
        .from(qrisSales)
        .where(
          and(eq(qrisSales.applicationId, loan.id), eq(qrisSales.simDay, day)),
        );
      if (booked) return;

      const onChain = await client.readContract({
        address: pool,
        abi: koperasiPoolAbi,
        functionName: "getLoan",
        args: [loanId],
      });
      // A loan the chain has closed (or never opened) sells nothing here.
      if (!PAYABLE_CHAIN_STATUSES.includes(onChain.status)) return;

      const gross = qrisSalesFor(loanId, day);
      let split = 0;
      if (LIVE_CHAIN_STATUSES.includes(onChain.status)) {
        await rejectReverted(tx, loan.borrowerId);
        const onItsWay = await inFlightAmount(tx, loan.id);
        split = splitCut({
          gross,
          bps: loan.splitBps,
          shortfall: weekShortfall(onChain, await chainNow()) - onItsWay,
          due: fromUnits(onChain.totalDue - onChain.paid) - onItsWay,
        });
      }

      const income = gross - split;
      const [sales] = await tx
        .insert(qrisSales)
        .values({
          applicationId: loan.id,
          simDay: day,
          gross,
          split,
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
      if (split > 0) {
        await queueRepayment(tx, {
          application: { id: loan.id, applicationRef: loan.applicationRef },
          pool,
          token,
          amount: split,
          origin: { source: "qris_split", simDay: dayNumber },
        });
        result.repaymentsQueued += 1;
      }
      result.loans += 1;
      result.incomeCredited += income;
    });
  }
  return result;
}
