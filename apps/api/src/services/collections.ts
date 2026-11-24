import { koperasiPoolAbi } from "@lokartha/shared";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { type Address, getAddress, type Hex, type PublicClient } from "viem";
import { loanIdOf } from "../chain/ids";
import type { Db } from "../db/client";
import {
  applications,
  borrowers,
  collectionCaseEvents,
  collectionCases,
  koperasi,
} from "../db/schema";
import { logger } from "../logger";
import { logFailure } from "./log-failure";
import {
  type CollectionStage,
  type Notice,
  type NotificationKind,
  notify,
  officersOf,
  type Recipient,
} from "./notifier";
import { LIVE_CHAIN_STATUSES } from "./repayments";

const DAY_S = 86_400n;
const WEEK_S = 604_800n;
/** The contract's `LoanStatus.Defaulted` and `WrittenOff`. */
const DEFAULTED_CHAIN_STATUSES: readonly number[] = [9, 10];

/** The applications whose loans are tracked while they are out. */
const COLLECTIBLE_STATUSES = ["active", "restructured", "defaulted"] as const;

/** Where a loan stands in collections, by its days past due (the contract's count). */
export function stageFor(daysPastDue: number): CollectionStage {
  if (daysPastDue <= 0) return "current";
  if (daysPastDue <= 7) return "reminder";
  if (daysPastDue <= 30) return "field_visit";
  if (daysPastDue <= 60) return "restructure_option";
  if (daysPastDue <= 90) return "late";
  return "default_ready";
}

/** What the contract reports of a loan's schedule (token units, seconds). */
export interface DueView {
  scheduleStart: bigint;
  scheduleDue: bigint;
  scheduleWeeks: number;
  paidSinceSchedule: bigint;
}

/**
 * The day (days since the epoch, UTC) the loan's next uncovered installment
 * falls due: the schedule's start plus `k` weeks, with `k` the contract's own
 * count of the installments that the payments so far cover, plus one. Nothing
 * when the schedule is paid up or none runs.
 */
export function nextDueDay(loan: DueView): number | undefined {
  if (loan.scheduleDue === 0n || loan.scheduleWeeks === 0) return undefined;
  const weeks = BigInt(loan.scheduleWeeks);
  const k = (loan.paidSinceSchedule * weeks) / loan.scheduleDue + 1n;
  if (k > weeks) return undefined;
  return Number((loan.scheduleStart + k * WEEK_S) / DAY_S);
}

export interface CollectionsDeps {
  db: Db;
  client: PublicClient;
}

export interface CollectionsOutcome {
  /** Cases opened, or moved to another stage or day count. */
  casesUpdated: number;
  notificationsWritten: number;
  /** Applications whose case failed and was left for the next run. */
  failed: string[];
}

/** The stage entries that tell the staff, and the borrower where it says so. */
const ENTRY_NOTICES: Partial<
  Record<CollectionStage, { kind: NotificationKind; borrower: boolean }>
> = {
  field_visit: { kind: "field_visit_task", borrower: false },
  restructure_option: { kind: "restructure_option", borrower: true },
  default_ready: { kind: "default_ready", borrower: false },
};

/**
 * Brings the collection case of every loan that is out up to the simulated day
 * (`day`, `YYYY-MM-DD`, which is day `dayNumber` since the epoch): the
 * contract's days past due give the stage, and notifications are written for
 * what is new. Each loan is read and written in a transaction of its own; a
 * loan that fails is logged and left for the next run.
 *
 * Running the same day again changes nothing: a case is written only when its
 * stage or days past due differ, and a notification once per recipient, loan,
 * kind and day. A loan that is paid up goes back to `current`, quietly.
 */
export async function runCollections(
  deps: CollectionsDeps,
  when: { day: string; dayNumber: number },
): Promise<CollectionsOutcome> {
  const { db, client } = deps;
  const loans = await db
    .select({
      id: applications.id,
      applicationRef: applications.applicationRef,
      koperasiId: applications.koperasiId,
      borrowerUserId: borrowers.userId,
      pool: koperasi.poolAddress,
    })
    .from(applications)
    .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
    .innerJoin(borrowers, eq(borrowers.id, applications.borrowerId))
    .where(
      and(
        sql`${koperasi.poolAddress} is not null`,
        or(
          inArray(applications.status, COLLECTIBLE_STATUSES),
          // A loan paid off has its case closed, if one is still open.
          and(
            eq(applications.status, "repaid"),
            sql`exists (
              select 1 from ${collectionCases} c
              where c.application_id = ${applications.id} and c.stage <> 'current'
            )`,
          ),
        ),
      ),
    )
    .orderBy(asc(applications.id));

  const outcome: CollectionsOutcome = {
    casesUpdated: 0,
    notificationsWritten: 0,
    failed: [],
  };
  for (const loan of loans) {
    if (!loan.pool) continue;
    const pool = getAddress(loan.pool);
    const loanId = loanIdOf(loan.applicationRef);
    try {
      const result = await db.transaction((tx) =>
        track(tx, client, { ...loan, ...when, pool, loanId }),
      );
      if (result.updated) outcome.casesUpdated += 1;
      outcome.notificationsWritten += result.notifications;
    } catch (error) {
      logFailure(
        "sim_day_collections_failed",
        { kind: "loan", id: loan.id },
        error,
      );
      outcome.failed.push(loan.id);
    }
  }
  return outcome;
}

interface ChainView extends DueView {
  status: number;
  daysPastDue: number;
}

/** The loan as the pool reports it, days past due included. */
async function readChain(
  client: PublicClient,
  pool: Address,
  loanId: Hex,
): Promise<ChainView> {
  const [loan, daysPastDue] = await Promise.all([
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "getLoan",
      args: [loanId],
    }),
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "daysPastDue",
      args: [loanId],
    }),
  ]);
  return {
    status: loan.status,
    scheduleStart: loan.scheduleStart,
    scheduleDue: loan.scheduleDue,
    scheduleWeeks: loan.scheduleWeeks,
    paidSinceSchedule: loan.paidSinceSchedule,
    daysPastDue: Number(daysPastDue),
  };
}

interface TrackInput {
  id: string;
  koperasiId: string;
  borrowerUserId: string;
  pool: Address;
  loanId: Hex;
  day: string;
  dayNumber: number;
}

const UNCHANGED = { updated: false, notifications: 0 };

/**
 * Brings one loan's case up to the day, in the transaction `tx`. The loan is
 * listed before its transaction begins, so what the list said may be stale:
 * the application row is locked first (the same order the recovery handlers
 * take: application, then case) and its status is read again; a loan that is
 * no longer out, or whose case is closed as `written_off` (a terminal stage),
 * is left alone. The chain is read only then, under the locks, so a
 * restructure or write-down that confirmed in between is never overwritten
 * with the state read before it.
 */
async function track(
  tx: Db,
  client: PublicClient,
  input: TrackInput,
): Promise<{ updated: boolean; notifications: number }> {
  const { id, day } = input;
  const [application] = await tx
    .select({ status: applications.status })
    .from(applications)
    .where(eq(applications.id, id))
    .for("share");
  if (
    !application ||
    !(
      application.status === "repaid" ||
      (COLLECTIBLE_STATUSES as readonly string[]).includes(application.status)
    )
  ) {
    return UNCHANGED;
  }
  let current = await lockCase(tx, id);
  if (current?.stage === "written_off") return UNCHANGED;
  const chain = await readChain(client, input.pool, input.loanId);
  // The contract counts no days past due for a loan it has defaulted or
  // written off, which is not the same as being up to date: such a loan stays
  // at `default_ready`, keeping the days it had.
  const closedOut = DEFAULTED_CHAIN_STATUSES.includes(chain.status);
  const daysPastDue =
    closedOut && chain.daysPastDue === 0
      ? (current?.daysPastDue ?? 0)
      : chain.daysPastDue;
  const stage: CollectionStage = closedOut
    ? "default_ready"
    : stageFor(daysPastDue);

  let updated = false;
  if (!current) {
    const [created] = await tx
      .insert(collectionCases)
      .values({
        applicationId: id,
        stage,
        daysPastDue,
        stageEnteredOn: day,
      })
      .onConflictDoNothing()
      .returning({ id: collectionCases.id });
    if (created) {
      await tx.insert(collectionCaseEvents).values({
        caseId: created.id,
        simDay: day,
        fromStage: null,
        toStage: stage,
        daysPastDue,
      });
      updated = true;
    } else {
      // A run of the same day got there first.
      current = await lockCase(tx, id);
    }
  }
  const entered = current === undefined ? updated : current.stage !== stage;
  if (current && (entered || current.daysPastDue !== daysPastDue)) {
    await tx
      .update(collectionCases)
      .set({
        stage,
        daysPastDue,
        stageEnteredOn: entered ? day : current.stageEnteredOn,
        updatedAt: sql`now()`,
      })
      .where(eq(collectionCases.id, current.id));
    if (entered) {
      await tx.insert(collectionCaseEvents).values({
        caseId: current.id,
        simDay: day,
        fromStage: current.stage as CollectionStage,
        toStage: stage,
        daysPastDue,
      });
    }
    updated = true;
  }

  const base = { applicationId: id, simDay: day, daysPastDue, stage };
  const borrower: Recipient = {
    userId: input.borrowerUserId,
    audience: "borrower",
  };
  let notifications = 0;
  const tell = async (
    kind: NotificationKind,
    recipients: readonly Recipient[],
  ): Promise<void> => {
    const notice: Notice = { ...base, kind };
    notifications += await notify(tx, recipients, notice);
  };

  if (stage === "reminder") await tell("reminder_overdue", [borrower]);
  if (
    stage === "current" &&
    LIVE_CHAIN_STATUSES.includes(chain.status) &&
    nextDueDay(chain) === input.dayNumber + 1
  ) {
    await tell("reminder_due_tomorrow", [borrower]);
  }
  const entry = entered ? ENTRY_NOTICES[stage] : undefined;
  if (entry) {
    const officers = await officersOf(tx, input.koperasiId);
    if (officers.length === 0) {
      logger.warn("collections_no_officers", { koperasiId: input.koperasiId });
    }
    await tell(entry.kind, entry.borrower ? [...officers, borrower] : officers);
  }
  return { updated, notifications };
}

/** The loan's case, locked for the rest of the transaction. */
export async function lockCase(
  tx: Db,
  applicationId: string,
): Promise<typeof collectionCases.$inferSelect | undefined> {
  const [row] = await tx
    .select()
    .from(collectionCases)
    .where(eq(collectionCases.applicationId, applicationId))
    .for("update");
  return row;
}
