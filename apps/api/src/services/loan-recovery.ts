import { koperasiPoolAbi, toUnits } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
} from "viem";
import { loanIdOf } from "../chain/ids";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import {
  applications,
  collectionCaseEvents,
  collectionCases,
} from "../db/schema";
import { ApiError } from "../errors";
import type { JobHandler } from "../relayer/handlers";
import type { JobKind } from "../relayer/jobs";
import { audit } from "./audit";
import { lockCase } from "./collections";
import type { CollectionStage } from "./notifier";
import { LIVE_CHAIN_STATUSES } from "./repayments";

/** The koperasi actions on a loan that is out: late, past due too long, or lost. */
export type RecoveryAction = "Restructure" | "MarkDefault" | "WriteDown";

/** What a restructure (`newWeeks`) or a write-down (`amount`, Rupiah) asks for. */
export interface RecoveryParams {
  newWeeks?: number;
  amount?: number;
}

export const MIN_RESTRUCTURE_WEEKS = 2;
export const MAX_RESTRUCTURE_WEEKS = 12;
/** The most Rupiah a write-down may name; far above any loan, below unsafe integers. */
export const MAX_WRITE_DOWN = 1_000_000_000_000;

const MAX_RESTRUCTURES = 2;
const DEFAULT_AFTER_DAYS = 90;
/** The contract's `LoanStatus.Defaulted` and `WrittenOff`. */
const DEFAULTED = 9;
const WRITTEN_OFF = 10;
const DAY_MS = 86_400_000;

interface RecoverySpec {
  /** The contract's `Action` enum value. */
  code: number;
  /** The application statuses the action may start from. */
  from: readonly string[];
  /** The status after the pool confirmed it. */
  to: string;
  job: JobKind;
  poolFunction: string;
  event: string;
  audit: string;
}

export const RECOVERY_SPECS = {
  Restructure: {
    code: 5,
    from: ["active", "restructured"],
    to: "restructured",
    job: "restructure",
    poolFunction: "restructure",
    event: "LoanRestructured",
    audit: "application.restructured",
  },
  MarkDefault: {
    code: 6,
    from: ["active", "restructured"],
    to: "defaulted",
    job: "markDefault",
    poolFunction: "markDefault",
    event: "LoanDefaulted",
    audit: "application.defaulted",
  },
  WriteDown: {
    code: 7,
    from: ["defaulted", "written_off"],
    to: "written_off",
    job: "writeDown",
    poolFunction: "writeDown",
    event: "LoanWrittenDown",
    audit: "application.written_down",
  },
} as const satisfies Record<RecoveryAction, RecoverySpec>;

export const isRecoveryAction = (action: string): action is RecoveryAction =>
  Object.hasOwn(RECOVERY_SPECS, action);

const ZERO_HASH: Hex = `0x${"00".repeat(32)}`;

/**
 * Whether `params` are the ones the action takes: a restructure a term of 2 to
 * 12 weeks, a write-down a whole positive Rupiah amount, a default nothing.
 */
export function validParams(
  action: RecoveryAction,
  params: RecoveryParams,
): boolean {
  const { newWeeks, amount } = params;
  switch (action) {
    case "Restructure":
      return (
        amount === undefined &&
        Number.isInteger(newWeeks) &&
        (newWeeks ?? 0) >= MIN_RESTRUCTURE_WEEKS &&
        (newWeeks ?? 0) <= MAX_RESTRUCTURE_WEEKS
      );
    case "WriteDown":
      return (
        newWeeks === undefined &&
        Number.isInteger(amount) &&
        (amount ?? 0) > 0 &&
        (amount ?? 0) <= MAX_WRITE_DOWN
      );
    case "MarkDefault":
      return newWeeks === undefined && amount === undefined;
  }
}

/**
 * What the pool binds the officer's signature to: for a restructure
 * `keccak256(abi.encode(newWeeks, reasonCommitment))`, for a write-down
 * `keccak256(abi.encode(amount in token units))`, and zero for a default.
 */
export function recoveryParamsHash(
  action: RecoveryAction,
  params: RecoveryParams,
  commitment: Hex | null,
): Hex {
  switch (action) {
    case "Restructure":
      if (params.newWeeks === undefined || commitment === null) {
        throw new Error("a restructure needs its term and reason commitment");
      }
      return keccak256(
        encodeAbiParameters(
          [{ type: "uint8" }, { type: "bytes32" }],
          [params.newWeeks, commitment],
        ),
      );
    case "WriteDown":
      if (params.amount === undefined) {
        throw new Error("a write-down needs its amount");
      }
      return keccak256(
        encodeAbiParameters([{ type: "uint256" }], [toUnits(params.amount)]),
      );
    case "MarkDefault":
      return ZERO_HASH;
  }
}

/**
 * Reads the loan from the pool and refuses (409 `INVALID_STATUS`) unless the
 * action is open to it now, with the same rules the pool enforces: a
 * restructure for a live loan 1 to 90 days past due with fewer than two
 * restructures, a default for a live loan more than 90 days past due, a
 * write-down for a defaulted or written-off loan and no more than its
 * remaining principal. Called when the approval is prepared and again when it
 * is signed, because the chain moves in between (a payment can cure the days
 * past due). Returns how many times the loan was restructured so far.
 */
export async function requireOpenToRecovery(
  client: PublicClient,
  pool: Address,
  loanId: Hex,
  action: RecoveryAction,
  params: RecoveryParams,
): Promise<{ restructureCount: number }> {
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
  const live = LIVE_CHAIN_STATUSES.includes(loan.status);
  const late = Number(daysPastDue);
  let open: boolean;
  switch (action) {
    case "Restructure":
      open =
        live &&
        late >= 1 &&
        late <= DEFAULT_AFTER_DAYS &&
        loan.restructureCount < MAX_RESTRUCTURES;
      break;
    case "MarkDefault":
      open = live && late > DEFAULT_AFTER_DAYS;
      break;
    case "WriteDown": {
      const remaining =
        loan.principal - loan.principalRepaid - loan.writtenDown;
      open =
        (loan.status === DEFAULTED || loan.status === WRITTEN_OFF) &&
        params.amount !== undefined &&
        toUnits(params.amount) <= remaining;
      break;
    }
  }
  if (!open) throw new ApiError(409, "INVALID_STATUS");
  return { restructureCount: loan.restructureCount };
}

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runs when the pool call of `action` is confirmed. The pool's own event must
 * name this application's loan id and carry what was sent (the term and the
 * reason commitment of a restructure, the amount of a write-down); then the
 * status moves on, the collection case follows (a restructure resets it to
 * `current`, a write-down closes it as `written_off`) and the job is audited.
 * A default that already took effect changes nothing.
 */
export function recoveryConfirmed(
  action: RecoveryAction,
  clock: Clock,
): JobHandler {
  const spec = RECOVERY_SPECS[action];
  return async (tx, job, receipt) => {
    if (!job.applicationId) throw new Error(`${action} job has no application`);
    const [application] = await tx
      .select({
        applicationRef: applications.applicationRef,
        status: applications.status,
      })
      .from(applications)
      .where(eq(applications.id, job.applicationId));
    if (!application) {
      throw new Error(`${action} job names an unknown application`);
    }
    const loanId = loanIdOf(application.applicationRef);
    const pool = getAddress(job.toAddress);
    const sent = Array.isArray(job.args) ? job.args : [];
    // Another contract can log any event: only the pool's own counts.
    const event = receipt.logs.find(
      (log) =>
        log.address === pool &&
        log.eventName === spec.event &&
        isRecord(log.args) &&
        lower(log.args.loanId) === loanId &&
        sentArgsMatch(action, log.args, sent),
    );
    if (!event) throw new Error(`no matching ${spec.event} event`);

    const [moved] = await tx
      .update(applications)
      .set({ status: spec.to })
      .where(
        and(
          eq(applications.id, job.applicationId),
          inArray(applications.status, [...spec.from]),
        ),
      )
      .returning({ id: applications.id });
    if (!moved) {
      // The default already took effect: nothing more to do.
      if (application.status === spec.to) return;
      throw new Error(
        `${action} confirmed for an application in ${application.status}`,
      );
    }
    const day = new Date(Math.floor(clock.nowMs() / DAY_MS) * DAY_MS)
      .toISOString()
      .slice(0, 10);
    if (action === "Restructure") {
      await moveCase(tx, job.applicationId, "current", day);
    }
    if (action === "WriteDown") {
      await moveCase(tx, job.applicationId, "written_off", day);
    }
    await audit(tx, {
      actorUserId: null,
      action: spec.audit,
      objectType: "application",
      objectId: job.applicationId,
      meta: { applicationId: job.applicationId, jobId: job.id },
    });
  };
}

/** Whether the event carries what the job sent: a restructure's term and commitment, a write-down's amount. */
function sentArgsMatch(
  action: RecoveryAction,
  args: Record<string, unknown>,
  sent: readonly unknown[],
): boolean {
  switch (action) {
    case "Restructure":
      return (
        String(args.newWeeks) === String(sent[1]) &&
        lower(args.reasonCommitment) === lower(sent[2])
      );
    case "WriteDown":
      return String(args.amount) === String(sent[1]);
    case "MarkDefault":
      return true;
  }
}

/**
 * Moves the loan's collection case to `stage`, with an event for the change.
 * A restructure resets it to `current` with no days past due (a loan without
 * a case has nothing to reset); a write-down closes it as `written_off`,
 * opening one when the loan never had a case. Moving a case that is already
 * there changes nothing.
 */
async function moveCase(
  tx: Db,
  applicationId: string,
  stage: "current" | "written_off",
  day: string,
): Promise<void> {
  let current = await lockCase(tx, applicationId);
  if (!current && stage === "written_off") {
    const [created] = await tx
      .insert(collectionCases)
      .values({ applicationId, stage, daysPastDue: 0, stageEnteredOn: day })
      .onConflictDoNothing()
      .returning({ id: collectionCases.id });
    if (created) {
      await tx.insert(collectionCaseEvents).values({
        caseId: created.id,
        simDay: day,
        fromStage: null,
        toStage: stage,
        daysPastDue: 0,
      });
      return;
    }
    // A simulated day opened it first.
    current = await lockCase(tx, applicationId);
  }
  if (!current) return;
  const daysPastDue = stage === "current" ? 0 : current.daysPastDue;
  const entered = current.stage !== stage;
  if (!entered && current.daysPastDue === daysPastDue) return;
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
}
