import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lte,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Sql } from "postgres";
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  encodeFunctionData,
  type Hex,
  keccak256,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from "viem";
import type { ChainClients } from "../chain/clients";
import { SENDERS, type Sender } from "../chain/config";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { rowsOf } from "../db/rows";
import { relayerJobs } from "../db/schema";
import { logger } from "../logger";
import type { HandlerRegistry } from "./handlers";
import {
  abiOf,
  compactReceipt,
  decodeArgs,
  type JobKind,
  type JobRow,
} from "./jobs";

/** Attempts after which a job is marked `failed`. It is retried only by `requeueJob`. */
export const MAX_ATTEMPTS = 5;
const DEFAULT_RECEIPT_TIMEOUT_MS = 30_000;
const DEFAULT_RECEIPT_POLL_MS = 500;
const MAX_ERROR_LENGTH = 200;
/** One global key: at most one drain runs across all API processes. */
const DRAIN_LOCK_KEY = 727_002;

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
  /** Calls that reverted after an earlier attempt did not reach the node. */
  needsReconcile: number;
}

type Outcome = keyof DrainResult;

/** The row changed under this drain: another process (or a requeue) owns it now. */
class LostJob extends Error {
  constructor() {
    super("relayer job changed concurrently");
    this.name = "LostJob";
  }
}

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

/** A node's answer to a transaction it already has, or already mined. */
const ALREADY_KNOWN =
  /already known|already imported|known transaction|nonce too low/i;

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

const ACTIVE = ["queued", "sending", "sent"] as const;

/**
 * The next job to work on: due, active, and the oldest active job of its
 * sender. A sender's later jobs wait for the earlier one to reach a final
 * state, backing off included, so its transactions go out in order.
 */
async function nextDueJob(
  deps: RelayerDeps,
  skip: readonly string[],
): Promise<JobRow | undefined> {
  const now = new Date(deps.clock.nowMs());
  const earlier = alias(relayerJobs, "earlier");
  const [job] = await deps.db
    .select()
    .from(relayerJobs)
    .where(
      and(
        inArray(relayerJobs.status, ACTIVE),
        or(
          isNull(relayerJobs.nextAttemptAt),
          lte(relayerJobs.nextAttemptAt, now),
        ),
        skip.length > 0 ? notInArray(relayerJobs.id, [...skip]) : undefined,
        notExists(
          deps.db
            .select({ one: sql`1` })
            .from(earlier)
            .where(
              and(
                eq(earlier.sender, relayerJobs.sender),
                inArray(earlier.status, ACTIVE),
                sql`(${earlier.createdAt}, ${earlier.id}) < (${relayerJobs.createdAt}, ${relayerJobs.id})`,
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(relayerJobs.createdAt), asc(relayerJobs.id))
    .limit(1);
  return job;
}

/**
 * Compare-and-set: changes the row only if it still has the status (and
 * hash) `job` was read with, and throws `LostJob` if it does not.
 */
async function transition(
  db: Db,
  job: JobRow,
  changes: Partial<typeof relayerJobs.$inferInsert>,
): Promise<JobRow> {
  const [row] = await db
    .update(relayerJobs)
    .set({ ...changes, updatedAt: sql`now()` })
    .where(
      and(
        eq(relayerJobs.id, job.id),
        eq(relayerJobs.status, job.status),
        job.txHash === null
          ? isNull(relayerJobs.txHash)
          : eq(relayerJobs.txHash, job.txHash),
      ),
    )
    .returning();
  if (!row) throw new LostJob();
  return row;
}

type Signing =
  | { kind: "signed"; job: JobRow }
  | { kind: "reverted"; errorName: string };

/**
 * Simulates the call; if it would succeed, signs it and stores the signed
 * transaction (status `sending`, hash, nonce) before anything is broadcast.
 */
async function sign(deps: RelayerDeps, job: JobRow): Promise<Signing> {
  if (!isSender(job.sender)) throw new Error(`unknown sender ${job.sender}`);
  const wallet = deps.clients.wallets[job.sender];
  const abi = abiOf(job.abiRef);
  const to = job.toAddress as Address;
  const args = decodeArgs(abi, job.functionName, job.args);
  try {
    await deps.clients.public.simulateContract({
      address: to,
      abi,
      functionName: job.functionName,
      args,
      account: wallet.account,
    });
  } catch (error) {
    const errorName = revertName(error);
    if (errorName === undefined) throw error;
    return { kind: "reverted", errorName };
  }
  try {
    const prepared = await wallet.prepareTransactionRequest({
      to,
      data: encodeFunctionData({
        abi,
        functionName: job.functionName,
        args,
      }),
    });
    const raw = await wallet.signTransaction(prepared);
    const stored = await transition(deps.db, job, {
      status: "sending",
      rawTx: raw,
      txHash: keccak256(raw),
      nonce: prepared.nonce,
    });
    return { kind: "signed", job: stored };
  } catch (error) {
    // The nonce the manager handed out was never used: make it ask the node.
    wallet.account.nonceManager?.reset({
      address: wallet.account.address,
      chainId: wallet.chain.id,
    });
    throw error;
  }
}

/** Sends the stored signed transaction. A node that already has it is fine. */
async function broadcast(deps: RelayerDeps, raw: Hex): Promise<void> {
  try {
    await deps.clients.public.sendRawTransaction({
      serializedTransaction: raw,
    });
  } catch (error) {
    const known =
      error instanceof BaseError &&
      error.walk((e) => e instanceof Error && ALREADY_KNOWN.test(e.message));
    if (!known) throw error;
  }
}

/**
 * The receipt of `hash`, or undefined when it is not mined. A transport error
 * surfaces at once, where waiting would swallow it until the timeout.
 */
async function findReceipt(
  deps: RelayerDeps,
  hash: Hex,
): Promise<TransactionReceipt | undefined> {
  try {
    return await deps.clients.public.getTransactionReceipt({ hash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return undefined;
    throw error;
  }
}

/** Runs the kind's handler and marks the job confirmed, in one DB transaction. */
async function confirm(
  deps: RelayerDeps,
  job: JobRow,
  receipt: TransactionReceipt,
): Promise<void> {
  const compact = compactReceipt(receipt);
  await deps.db.transaction(async (tx) => {
    const handler = deps.handlers.get(job.kind as JobKind);
    if (handler) await handler(tx, job, compact);
    // Throws `LostJob` when the row moved on, which undoes the handler too.
    await transition(tx, job, {
      status: "confirmed",
      receipt: compact,
      lastError: null,
      nextAttemptAt: null,
    });
  });
}

/**
 * Counts a failed attempt and schedules the next one 2^attempts seconds from
 * now. The job keeps its status, and with it any signed transaction, which
 * the retry broadcasts again rather than signing a new one, until
 * `MAX_ATTEMPTS`, when it becomes `failed`.
 */
async function recordFailure(
  deps: RelayerDeps,
  job: JobRow,
  failure: unknown,
): Promise<Outcome> {
  const attempts = job.attempts + 1;
  const failed = attempts >= MAX_ATTEMPTS;
  logger.error("relayer_job_attempt_failed", {
    jobId: job.id,
    kind: job.kind,
    attempts,
    errorName: failure instanceof Error ? failure.name : "unknown",
  });
  await transition(deps.db, job, {
    status: failed ? "failed" : job.status,
    attempts,
    nextAttemptAt: new Date(deps.clock.nowMs() + 2 ** attempts * 1000),
    lastError: describeError(failure),
  });
  return failed ? "failed" : "retried";
}

async function attempt(deps: RelayerDeps, job: JobRow): Promise<Outcome> {
  let current = job;
  try {
    if (current.txHash === null) {
      const signing = await sign(deps, current);
      if (signing.kind === "reverted") {
        // A call that reverts after an earlier attempt failed may have been
        // sent by that attempt: it needs a person, not a terminal verdict.
        const needsReconcile = current.attempts > 0;
        await transition(deps.db, current, {
          status: needsReconcile ? "needs_reconcile" : "reverted",
          lastError: signing.errorName,
          attempts: current.attempts + 1,
          nextAttemptAt: null,
        });
        return needsReconcile ? "needsReconcile" : "reverted";
      }
      current = signing.job;
    }
    const hash = current.txHash as Hex;
    let receipt = await findReceipt(deps, hash);
    if (!receipt) {
      // The same signed bytes every time: harmless if the node has them.
      if (current.rawTx) await broadcast(deps, current.rawTx as Hex);
      if (current.status !== "sent") {
        current = await transition(deps.db, current, { status: "sent" });
      }
      receipt = await deps.clients.public.waitForTransactionReceipt({
        hash,
        timeout: deps.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS,
        pollingInterval: deps.receiptPollMs ?? DEFAULT_RECEIPT_POLL_MS,
      });
    }
    if (receipt.status === "reverted") {
      await transition(deps.db, current, {
        status: "reverted",
        lastError: "TransactionReverted",
        attempts: current.attempts + 1,
        nextAttemptAt: null,
      });
      return "reverted";
    }
    await confirm(deps, current, receipt);
    return "confirmed";
  } catch (error) {
    if (error instanceof LostJob) throw error;
    return recordFailure(deps, current, error);
  }
}

/** One job; "lost" when another process changed it first. */
async function processJob(
  deps: RelayerDeps,
  job: JobRow,
): Promise<Outcome | "lost"> {
  try {
    return await attempt(deps, job);
  } catch (error) {
    if (error instanceof LostJob) return "lost";
    throw error;
  }
}

/**
 * Runs `run` while holding the global drain lock, a session-level advisory
 * lock on a connection of its own, so it is released if this process dies.
 * Resolves undefined without running when another process holds the lock.
 * (PGlite has one connection, so there the call is only re-entrant.)
 */
async function withDrainLock<T>(
  db: Db,
  run: () => Promise<T>,
): Promise<T | undefined> {
  const client = "$client" in db ? db.$client : undefined;
  if (typeof client === "function") {
    const reserved = await (client as Sql).reserve();
    try {
      const [row] = await reserved<
        { locked: boolean }[]
      >`select pg_try_advisory_lock(${DRAIN_LOCK_KEY}) as locked`;
      if (!row?.locked) return undefined;
      try {
        return await run();
      } finally {
        await reserved`select pg_advisory_unlock(${DRAIN_LOCK_KEY})`;
      }
    } finally {
      reserved.release();
    }
  }
  const [row] = rowsOf<{ locked: boolean }>(
    await db.execute(
      sql`select pg_try_advisory_lock(${DRAIN_LOCK_KEY}) as locked`,
    ),
  );
  if (!row?.locked) return undefined;
  try {
    return await run();
  } finally {
    await db.execute(sql`select pg_advisory_unlock(${DRAIN_LOCK_KEY})`);
  }
}

/** Databases with a drain running in this process. */
const draining = new WeakSet<Db>();

const emptyResult = (): DrainResult => ({
  confirmed: 0,
  reverted: 0,
  retried: 0,
  failed: 0,
  needsReconcile: 0,
});

/**
 * Processes every job that is due, oldest first and one at a time, so one
 * sender's jobs never run in parallel and its nonces stay in order. Only one
 * drain runs at a time: a second call in this process, or in another one
 * (the advisory lock), returns at once with nothing done. A job whose attempt
 * fails is scheduled into the future, so the loop ends.
 */
export async function drain(deps: RelayerDeps): Promise<DrainResult> {
  const result = emptyResult();
  if (draining.has(deps.db)) return result;
  draining.add(deps.db);
  try {
    await withDrainLock(deps.db, async () => {
      const lost: string[] = [];
      for (;;) {
        const job = await nextDueJob(deps, lost);
        if (!job) return;
        const outcome = await processJob(deps, job);
        if (outcome === "lost") lost.push(job.id);
        else result[outcome] += 1;
      }
    });
    return result;
  } finally {
    draining.delete(deps.db);
  }
}
