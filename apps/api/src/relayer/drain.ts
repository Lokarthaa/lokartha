import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  parseEventLogs,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from "viem";
import type { ChainClients } from "../chain/clients";
import { SENDERS, type Sender } from "../chain/config";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { relayerJobs } from "../db/schema";
import { logger } from "../logger";
import type { HandlerRegistry } from "./handlers";
import {
  abiOf,
  decodeArgs,
  type JobKind,
  type JobReceipt,
  type JobRow,
  toJson,
} from "./jobs";

/** Attempts after which a job is marked `failed` (it is still retried, more slowly). */
export const MAX_ATTEMPTS = 5;
/** The backoff doubles per attempt: 2^attempts seconds, up to this cap. */
const MAX_BACKOFF_SECONDS = 3600;
const DEFAULT_RECEIPT_TIMEOUT_MS = 30_000;
const DEFAULT_RECEIPT_POLL_MS = 500;
const MAX_ERROR_LENGTH = 200;

export interface RelayerDeps {
  db: Db;
  clients: ChainClients;
  /** The source of "now" for retry backoff. */
  clock: Clock;
  handlers: HandlerRegistry;
  /** How long to wait for a receipt before the attempt counts as failed. */
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
}

export interface DrainResult {
  /** Jobs that reached `confirmed`. */
  confirmed: number;
  /** Jobs that ended `reverted`: never retried. */
  reverted: number;
  /** Attempts that hit an RPC or handler error and will be retried. */
  retried: number;
  /** Attempts that left the job `failed` after `MAX_ATTEMPTS`. */
  failed: number;
}

type Outcome = keyof DrainResult;

const isSender = (value: string): value is Sender =>
  (SENDERS as readonly string[]).includes(value);

/**
 * The contract error name when `error` is a revert, so it is never retried.
 * Anything else (transport, timeout, node errors) is undefined and retried.
 */
function revertName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const reverted = error.walk(
    (e) => e instanceof ContractFunctionRevertedError,
  );
  if (reverted instanceof ContractFunctionRevertedError) {
    return reverted.data?.errorName ?? "UnknownRevert";
  }
  if (error.walk((e) => e instanceof ContractFunctionZeroDataError)) {
    return "NoContractCode";
  }
  return undefined;
}

/**
 * What goes in `last_error`, which a client can read: the short message of a
 * viem error (it holds no URL or arguments) or the error's name. Never the
 * full message of an unknown error.
 */
function describeError(error: unknown): string {
  if (error instanceof BaseError) {
    return error.shortMessage.slice(0, MAX_ERROR_LENGTH);
  }
  return error instanceof Error
    ? `HANDLER_ERROR: ${error.name}`
    : "UNKNOWN_ERROR";
}

function compactReceipt(job: JobRow, receipt: TransactionReceipt): JobReceipt {
  const logs = parseEventLogs({
    abi: abiOf(job.abiRef),
    logs: receipt.logs,
  }).map((log) => ({
    address: log.address,
    eventName: log.eventName,
    args: toJson("args" in log ? log.args : {}),
  }));
  return {
    blockNumber: Number(receipt.blockNumber),
    status: receipt.status,
    logs,
  };
}

async function nextDueJob(deps: RelayerDeps): Promise<JobRow | undefined> {
  const now = new Date(deps.clock.nowMs());
  const [job] = await deps.db
    .select()
    .from(relayerJobs)
    .where(
      and(
        // `failed` jobs are retried too, once their (long) backoff has passed.
        inArray(relayerJobs.status, ["queued", "sent", "failed"]),
        or(
          isNull(relayerJobs.nextAttemptAt),
          lte(relayerJobs.nextAttemptAt, now),
        ),
      ),
    )
    .orderBy(asc(relayerJobs.createdAt), asc(relayerJobs.id))
    .limit(1);
  return job;
}

type Submission =
  | { kind: "sent"; job: JobRow }
  | { kind: "reverted"; errorName: string };

/** Simulates the call, and sends it only if it would succeed. */
async function submit(deps: RelayerDeps, job: JobRow): Promise<Submission> {
  if (!isSender(job.sender)) throw new Error(`unknown sender ${job.sender}`);
  const wallet = deps.clients.wallets[job.sender];
  const abi = abiOf(job.abiRef);
  const call = {
    address: job.toAddress as Address,
    abi,
    functionName: job.functionName,
    args: decodeArgs(abi, job.functionName, job.args),
  };
  try {
    await deps.clients.public.simulateContract({
      ...call,
      account: wallet.account,
    });
  } catch (error) {
    const errorName = revertName(error);
    if (errorName === undefined) throw error;
    return { kind: "reverted", errorName };
  }
  const hash = await wallet.writeContract(call);
  // The hash is what matters; the nonce is for the record only.
  const nonce = await deps.clients.public
    .getTransaction({ hash })
    .then((tx) => tx.nonce)
    .catch(() => null);
  const [sent] = await deps.db
    .update(relayerJobs)
    .set({ status: "sent", txHash: hash, nonce, updatedAt: sql`now()` })
    .where(eq(relayerJobs.id, job.id))
    .returning();
  if (!sent) throw new Error("relayer job vanished while sending");
  return { kind: "sent", job: sent };
}

/** Ends a job as `reverted`. It counts as one attempt and is never retried. */
async function markReverted(
  deps: RelayerDeps,
  job: JobRow,
  errorName: string,
): Promise<void> {
  await deps.db
    .update(relayerJobs)
    .set({
      status: "reverted",
      lastError: errorName,
      attempts: job.attempts + 1,
      nextAttemptAt: null,
      updatedAt: sql`now()`,
    })
    .where(eq(relayerJobs.id, job.id));
}

/** Runs the kind's handler and marks the job confirmed, in one DB transaction. */
async function confirm(
  deps: RelayerDeps,
  job: JobRow,
  receipt: TransactionReceipt,
): Promise<void> {
  const compact = compactReceipt(job, receipt);
  await deps.db.transaction(async (tx) => {
    const handler = deps.handlers.get(job.kind as JobKind);
    if (handler) await handler(tx, job, compact);
    await tx
      .update(relayerJobs)
      .set({
        status: "confirmed",
        receipt: compact,
        lastError: null,
        nextAttemptAt: null,
        updatedAt: sql`now()`,
      })
      .where(eq(relayerJobs.id, job.id));
  });
}

/**
 * Counts a failed attempt and schedules the next one 2^attempts seconds from
 * now. The job keeps its status (a `sent` job keeps its hash and is retried by
 * reading the receipt again, never by sending again) until `MAX_ATTEMPTS`,
 * when it becomes `failed`.
 */
async function recordFailure(
  deps: RelayerDeps,
  job: JobRow,
  failure: unknown,
): Promise<Outcome> {
  const attempts = job.attempts + 1;
  const backoff = Math.min(2 ** attempts, MAX_BACKOFF_SECONDS);
  const failed = attempts >= MAX_ATTEMPTS;
  logger.error("relayer_job_attempt_failed", {
    jobId: job.id,
    kind: job.kind,
    attempts,
    errorName: failure instanceof Error ? failure.name : "unknown",
  });
  await deps.db
    .update(relayerJobs)
    .set({
      status: failed ? "failed" : job.status,
      attempts,
      nextAttemptAt: new Date(deps.clock.nowMs() + backoff * 1000),
      lastError: describeError(failure),
      updatedAt: sql`now()`,
    })
    .where(eq(relayerJobs.id, job.id));
  return failed ? "failed" : "retried";
}

/**
 * The receipt of `hash`. One direct read first: a transport error surfaces at
 * once, where waiting would swallow it until the timeout. Only a transaction
 * that is not mined yet is waited for.
 */
async function receiptOf(
  deps: RelayerDeps,
  hash: Hex,
): Promise<TransactionReceipt> {
  try {
    return await deps.clients.public.getTransactionReceipt({ hash });
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
  }
  return deps.clients.public.waitForTransactionReceipt({
    hash,
    timeout: deps.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS,
    pollingInterval: deps.receiptPollMs ?? DEFAULT_RECEIPT_POLL_MS,
  });
}

async function processJob(deps: RelayerDeps, job: JobRow): Promise<Outcome> {
  let current = job;
  try {
    if (!current.txHash) {
      const submission = await submit(deps, current);
      if (submission.kind === "reverted") {
        await markReverted(deps, current, submission.errorName);
        return "reverted";
      }
      current = submission.job;
    }
    const receipt = await receiptOf(deps, current.txHash as Hex);
    if (receipt.status === "reverted") {
      await markReverted(deps, current, "TransactionReverted");
      return "reverted";
    }
    await confirm(deps, current, receipt);
    return "confirmed";
  } catch (error) {
    return recordFailure(deps, current, error);
  }
}

/**
 * Processes every job that is due, oldest first and one at a time, so one
 * sender's jobs never run in parallel and its nonces stay in order. A job
 * whose attempt fails is scheduled into the future, so the loop ends.
 */
export async function drain(deps: RelayerDeps): Promise<DrainResult> {
  const result: DrainResult = {
    confirmed: 0,
    reverted: 0,
    retried: 0,
    failed: 0,
  };
  for (;;) {
    const job = await nextDueJob(deps);
    if (!job) return result;
    result[await processJob(deps, job)] += 1;
  }
}
