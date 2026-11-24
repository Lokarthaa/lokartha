import {
  and,
  asc,
  eq,
  exists,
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
  parseTransaction,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from "viem";
import type { ChainClients, SenderWallet } from "../chain/clients";
import { SENDERS, type Sender } from "../chain/config";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { rowsOf } from "../db/rows";
import { relayerJobs } from "../db/schema";
import { logger } from "../logger";
import type { HandlerRegistry } from "./handlers";
import {
  abiForSimulation,
  abiOf,
  compactReceipt,
  decodeArgs,
  type JobKind,
  type JobRow,
  NONCE_CONSUMED,
} from "./jobs";

/** Attempts after which a job is marked `failed` (or `handler_failed`). It is retried only by `requeueJob`. */
export const MAX_ATTEMPTS = 5;
const DEFAULT_RECEIPT_TIMEOUT_MS = 30_000;
const DEFAULT_RECEIPT_POLL_MS = 500;
const MAX_ERROR_LENGTH = 200;
/** One global key: at most one drain runs across all API processes. */
export const DRAIN_LOCK_KEY = 727_002;

export interface RelayerDeps {
  db: Db;
  clients: ChainClients;
  /** The source of "now" for retry backoff. */
  clock: Clock;
  handlers: HandlerRegistry;
  /** Aborted when the process is shutting down: the drain stops between jobs. */
  signal?: AbortSignal;
  /** How long to wait for a receipt before the attempt counts as failed. */
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
  /**
   * Blocks a transaction must have on top of it (its own included) before the
   * job is confirmed or marked reverted: a job whose receipt is younger stays
   * `sent` and is looked at again by the next drain. Defaults to 1.
   */
  confirmations?: number;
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
/** A mined job that does not have its confirmations yet: nothing changed, look again later. */
type Waiting = "waiting";

/** The row changed under this drain: another process (or a requeue) owns it now. */
class LostJob extends Error {
  constructor() {
    super("relayer job changed concurrently");
    this.name = "LostJob";
  }
}

/** The handler of a mined job threw: the transaction itself is settled. */
class HandlerFailed extends Error {
  constructor(readonly original: unknown) {
    super("job handler failed");
    this.name = "HandlerFailed";
  }
}

/** `last_error` of a stored transaction with no gas limit, which is never estimated again. */
const MISSING_GAS_LIMIT = "MissingGasLimit";

/** The stored transaction carries no gas limit to reuse. */
class MissingGasLimit extends Error {
  constructor() {
    super("stored transaction has no gas limit");
    this.name = MISSING_GAS_LIMIT;
  }
}

const isSender = (value: string): value is Sender =>
  (SENDERS as readonly string[]).includes(value);

/**
 * The contract error name when `error` is a revert, so it is never retried.
 * Anything else (transport, timeout, node errors) is undefined and retried.
 */
export function revertName(error: unknown): string | undefined {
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

/** The node already has this very transaction. */
const ALREADY_KNOWN = /already known|already imported|known transaction/i;
/** The sender's nonce was used already, by this transaction or by another. */
const NONCE_TOO_LOW = /nonce too low/i;
/** The fees no longer pay for inclusion, or do not outbid the pending transaction. */
const FEE_TOO_LOW =
  /underpriced|max fee per gas less than block base fee|fee cap|gas price too low/i;

type BroadcastAnswer = "known" | "nonce-too-low" | "fees-too-low" | "other";

function classifyBroadcastError(error: unknown): BroadcastAnswer {
  const matches = (pattern: RegExp): boolean =>
    error instanceof BaseError &&
    !!error.walk((e) => e instanceof Error && pattern.test(e.message));
  if (matches(NONCE_TOO_LOW)) return "nonce-too-low";
  if (matches(ALREADY_KNOWN)) return "known";
  if (matches(FEE_TOO_LOW)) return "fees-too-low";
  return "other";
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

const ACTIVE = ["queued", "sending", "sent"] as const;
/**
 * Only these free a sender: any other state may still hold a nonce. A
 * `handler_failed` job's transaction is mined, so its nonce is spent.
 */
const FINAL = ["confirmed", "reverted", "handler_failed"] as const;

/**
 * The next job to work on: due, active, and with no earlier job of its sender
 * that is not `confirmed` or `reverted`. A sender's later jobs wait for the
 * earlier one, backing off, `failed` and `needs_reconcile` included: such a
 * job may hold a nonce, and a later transaction would sit behind it forever.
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
                notInArray(earlier.status, [...FINAL]),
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
  const wallet = walletOf(deps, job);
  const abi = abiOf(job.abiRef);
  const to = job.toAddress as Address;
  const args = decodeArgs(abi, job.functionName, job.args);
  try {
    await deps.clients.public.simulateContract({
      address: to,
      // With the errors of every known contract, so a revert from a contract
      // the call reaches (the pool's governance) surfaces by name.
      abi: abiForSimulation(job.abiRef),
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

function walletOf(deps: RelayerDeps, job: JobRow): SenderWallet {
  if (!isSender(job.sender)) throw new Error(`unknown sender ${job.sender}`);
  return deps.clients.wallets[job.sender];
}

/** The chain has used this job's nonce, and none of the job's own transactions is mined. */
class NonceConsumed extends Error {
  constructor() {
    super("nonce used by another transaction");
    this.name = "NonceConsumed";
  }
}

/**
 * The receipt of the job's transaction or of an earlier signed version of it,
 * or undefined when none is mined. A transport error surfaces at once, where
 * waiting would swallow it until the timeout.
 */
async function findReceipt(
  deps: RelayerDeps,
  job: JobRow,
): Promise<TransactionReceipt | undefined> {
  for (const hash of [job.txHash, ...job.supersededTxHashes]) {
    if (hash === null) continue;
    try {
      return await deps.clients.public.getTransactionReceipt({
        hash: hash as Hex,
      });
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
    }
  }
  return undefined;
}

const ownsReceipt = (job: JobRow, receipt: TransactionReceipt): boolean =>
  receipt.transactionHash === job.txHash ||
  job.supersededTxHashes.includes(receipt.transactionHash);

/** Sends raw bytes. A node that already has them is fine. */
async function sendRaw(deps: RelayerDeps, raw: Hex): Promise<BroadcastAnswer> {
  try {
    await deps.clients.public.sendRawTransaction({
      serializedTransaction: raw,
    });
    return "known";
  } catch (error) {
    const answer = classifyBroadcastError(error);
    if (answer === "other") throw error;
    return answer;
  }
}

const bumped = (fee: bigint | undefined): bigint =>
  ((fee ?? 0n) * 125n) / 100n + 1n;
const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/**
 * Signs the same call again at the same nonce with higher fees, and stores
 * it (keeping the old hash) before it is broadcast. Used when the node will
 * not take the stored transaction for being underpriced.
 */
async function resign(deps: RelayerDeps, job: JobRow): Promise<JobRow> {
  const wallet = walletOf(deps, job);
  const old = parseTransaction(job.rawTx as Hex);
  if (job.nonce === null || !old.to || !old.data || !("maxFeePerGas" in old)) {
    throw new Error("stored transaction cannot be signed again");
  }
  // Without the original limit viem would estimate one on top of the pending
  // call, which can make it look like a revert: a person decides instead.
  if (old.gas === undefined) throw new MissingGasLimit();
  const estimate = await deps.clients.public.estimateFeesPerGas();
  const maxPriorityFeePerGas = larger(
    estimate.maxPriorityFeePerGas ?? 0n,
    bumped(old.maxPriorityFeePerGas),
  );
  const maxFeePerGas = larger(
    larger(estimate.maxFeePerGas ?? 0n, bumped(old.maxFeePerGas)),
    maxPriorityFeePerGas,
  );
  const prepared = await wallet.prepareTransactionRequest({
    to: old.to,
    data: old.data,
    gas: old.gas,
    // An explicit nonce: the nonce manager hands out nothing here.
    nonce: job.nonce,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  const raw = await wallet.signTransaction(prepared);
  return transition(deps.db, job, {
    status: "sending",
    rawTx: raw,
    txHash: keccak256(raw),
    supersededTxHashes: [...job.supersededTxHashes, job.txHash as string],
  });
}

/**
 * Broadcasts the job's stored transaction (the same bytes as before, or a
 * re-signed one when the fees no longer pay). `track` is told of the new row
 * as soon as a re-signed transaction is stored, so a failure after that is
 * recorded against the row as it is now. Throws `NonceConsumed` when the node
 * says the nonce is used.
 */
async function rebroadcast(
  deps: RelayerDeps,
  job: JobRow,
  track: (job: JobRow) => void,
): Promise<JobRow> {
  const answer = await sendRaw(deps, job.rawTx as Hex);
  if (answer === "nonce-too-low") throw new NonceConsumed();
  if (answer !== "fees-too-low") return job;
  const replacement = await resign(deps, job);
  // From here the row has the new hash: a failure below must be counted on it.
  track(replacement);
  if ((await sendRaw(deps, replacement.rawTx as Hex)) === "nonce-too-low") {
    throw new NonceConsumed();
  }
  return replacement;
}

type Pending =
  | { kind: "mined"; receipt: TransactionReceipt }
  | { kind: "waiting"; job: JobRow }
  /** The nonce is gone and no transaction of the job is mined: a person decides. */
  | { kind: "stuck" };

/**
 * Settles a nonce the chain has used: either our transaction was mined, or it
 * never will be. A node can count the nonce before it serves the receipt (or
 * answer from a replica that is a block behind), and "stuck" is a verdict that
 * lets an admin sign the call again: so the receipt is asked for twice, a poll
 * apart, before it is given.
 */
async function settle(deps: RelayerDeps, job: JobRow): Promise<Pending> {
  let receipt = await findReceipt(deps, job);
  if (!receipt) {
    await sleep(deps.receiptPollMs ?? DEFAULT_RECEIPT_POLL_MS);
    receipt = await findReceipt(deps, job);
  }
  return receipt ? { kind: "mined", receipt } : { kind: "stuck" };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Makes sure the job's signed transaction is on its way. While the account's
 * confirmed nonce has not passed the job's, the transaction can still be
 * mined, so it is broadcast again (harmless when the node has it). Once it has
 * passed, either a receipt exists or the nonce went to something else.
 */
async function ensureBroadcast(
  deps: RelayerDeps,
  job: JobRow,
  track: (job: JobRow) => void,
): Promise<Pending> {
  let current = job;
  const follow = (next: JobRow): void => {
    current = next;
    track(next);
  };
  if (current.rawTx !== null && current.nonce !== null) {
    const latest = await deps.clients.public.getTransactionCount({
      address: walletOf(deps, current).account.address,
      blockTag: "latest",
    });
    if (latest > current.nonce) return settle(deps, current);
    try {
      follow(await rebroadcast(deps, current, follow));
    } catch (error) {
      if (error instanceof NonceConsumed) return settle(deps, current);
      throw error;
    }
  }
  if (current.status !== "sent") {
    current = await transition(deps.db, current, { status: "sent" });
  }
  return { kind: "waiting", job: current };
}

/**
 * Marks the job confirmed, with its receipt, and then runs the kind's handler,
 * in one DB transaction. The handler therefore sees the job as the chain left
 * it (`confirmed`, receipt stored), exactly as anyone reading it later does.
 */
async function confirm(
  deps: RelayerDeps,
  job: JobRow,
  receipt: TransactionReceipt,
): Promise<void> {
  // By hash, so a reorganised block can never lend its timestamp to the receipt.
  const block = await deps.clients.public.getBlock({
    blockHash: receipt.blockHash,
  });
  const compact = compactReceipt(receipt, Number(block.timestamp));
  await deps.db.transaction(async (tx) => {
    // Throws `LostJob` when the row moved on, which stops the handler too.
    const confirmed = await transition(tx, job, {
      status: "confirmed",
      txHash: receipt.transactionHash,
      receipt: compact,
      lastError: null,
      nextAttemptAt: null,
    });
    const handler = deps.handlers.get(job.kind as JobKind);
    // A handler that throws undoes the status change with its own writes.
    if (!handler) return;
    try {
      await handler(tx, confirmed, compact);
    } catch (error) {
      throw new HandlerFailed(error);
    }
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
  // A handler that keeps throwing is not the transaction's fault: it is mined
  // and owned, so it ends `handler_failed`, which holds no sender back.
  const handlerFailed = failure instanceof HandlerFailed;
  const cause = handlerFailed ? failure.original : failure;
  logger.error("relayer_job_attempt_failed", {
    jobId: job.id,
    kind: job.kind,
    attempts,
    errorName: cause instanceof Error ? cause.name : "unknown",
  });
  if (failed && handlerFailed) {
    logger.error("relayer_handler_failed", {
      jobId: job.id,
      kind: job.kind,
      errorName: cause instanceof Error ? cause.name : "unknown",
    });
  }
  const terminal = handlerFailed ? "handler_failed" : "failed";
  await transition(deps.db, job, {
    status: failed ? terminal : job.status,
    attempts,
    nextAttemptAt: new Date(deps.clock.nowMs() + 2 ** attempts * 1000),
    lastError: describeError(cause),
  });
  return failed ? "failed" : "retried";
}

/** True once the block of `receipt` has `deps.confirmations` blocks on top of it (itself included). */
async function isDeepEnough(
  deps: RelayerDeps,
  receipt: TransactionReceipt,
): Promise<boolean> {
  const needed = BigInt(deps.confirmations ?? 1);
  if (needed <= 1n) return true;
  // Never a cached height: the client keeps one for a polling interval.
  const latest = await deps.clients.public.getBlockNumber({ cacheTime: 0 });
  return latest - receipt.blockNumber + 1n >= needed;
}

async function attempt(
  deps: RelayerDeps,
  job: JobRow,
): Promise<Outcome | Waiting> {
  let current = job;
  try {
    if (current.txHash === null) {
      const signing = await sign(deps, current);
      if (signing.kind === "reverted") {
        // No transaction of this job was ever signed (the signed bytes are
        // stored before anything is broadcast), so none can be on chain: the
        // revert is the verdict, however many attempts failed before it.
        await transition(deps.db, current, {
          status: "reverted",
          lastError: signing.errorName,
          attempts: current.attempts + 1,
          nextAttemptAt: null,
        });
        return "reverted";
      }
      current = signing.job;
    }
    let receipt = await findReceipt(deps, current);
    if (!receipt) {
      const pending = await ensureBroadcast(deps, current, (next) => {
        current = next;
      });
      if (pending.kind === "waiting") {
        current = pending.job;
        receipt = await deps.clients.public.waitForTransactionReceipt({
          hash: current.txHash as Hex,
          timeout: deps.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS,
          pollingInterval: deps.receiptPollMs ?? DEFAULT_RECEIPT_POLL_MS,
        });
      } else if (pending.kind === "mined") {
        receipt = pending.receipt;
      }
    }
    // A receipt that is none of this job's transactions (the nonce was taken
    // by another one) must never run this job's handler.
    if (!receipt || !ownsReceipt(current, receipt)) {
      await transition(deps.db, current, {
        status: "needs_reconcile",
        lastError: NONCE_CONSUMED,
        attempts: current.attempts + 1,
        nextAttemptAt: null,
      });
      return "needsReconcile";
    }
    if (!(await isDeepEnough(deps, receipt))) {
      // Not final yet: it stays `sent`, and the next drain asks again.
      if (current.status === "sending") {
        await transition(deps.db, current, { status: "sent" });
      }
      return "waiting";
    }
    if (receipt.status === "reverted") {
      await transition(deps.db, current, {
        status: "reverted",
        txHash: receipt.transactionHash,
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
    if (error instanceof MissingGasLimit) {
      await transition(deps.db, current, {
        status: "needs_reconcile",
        lastError: MISSING_GAS_LIMIT,
        attempts: current.attempts + 1,
        nextAttemptAt: null,
      });
      return "needsReconcile";
    }
    return recordFailure(deps, current, error);
  }
}

/** One job; "lost" when another process changed it first. */
async function processJob(
  deps: RelayerDeps,
  job: JobRow,
): Promise<Outcome | Waiting | "lost"> {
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
    // True while this session may still hold the lock (also if asking failed).
    let mayHoldLock = true;
    try {
      const [row] = await reserved<
        { locked: boolean }[]
      >`select pg_try_advisory_lock(${DRAIN_LOCK_KEY}) as locked`;
      if (!row?.locked) {
        mayHoldLock = false;
        return undefined;
      }
      try {
        return await run();
      } finally {
        mayHoldLock =
          !(await reserved`select pg_advisory_unlock(${DRAIN_LOCK_KEY})`
            .then(() => true)
            .catch(() => false));
      }
    } finally {
      if (mayHoldLock) {
        // Unlocking failed: end the session, so the pool never hands this
        // connection, and the lock with it, to anyone else.
        await reserved`select pg_terminate_backend(pg_backend_pid())`.catch(
          () => {},
        );
      }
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

/**
 * Logs each sender that is held up by a `failed` or `needs_reconcile` job,
 * with the job that needs a person. Once per drain.
 */
async function logBlockedSenders(deps: RelayerDeps): Promise<void> {
  const later = alias(relayerJobs, "later");
  const blockers = await deps.db
    .select({ id: relayerJobs.id, sender: relayerJobs.sender })
    .from(relayerJobs)
    .where(
      and(
        inArray(relayerJobs.status, ["failed", "needs_reconcile"]),
        exists(
          deps.db
            .select({ one: sql`1` })
            .from(later)
            .where(
              and(
                eq(later.sender, relayerJobs.sender),
                inArray(later.status, ACTIVE),
                sql`(${relayerJobs.createdAt}, ${relayerJobs.id}) < (${later.createdAt}, ${later.id})`,
              ),
            ),
        ),
      ),
    );
  for (const blocker of blockers) {
    logger.error("relayer_sender_blocked", {
      sender: blocker.sender,
      jobId: blocker.id,
    });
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
  if (draining.has(deps.db) || deps.signal?.aborted) return result;
  draining.add(deps.db);
  try {
    await withDrainLock(deps.db, async () => {
      const lost: string[] = [];
      for (;;) {
        if (deps.signal?.aborted) return;
        const job = await nextDueJob(deps, lost);
        if (!job) break;
        const outcome = await processJob(deps, job);
        // Neither is looked at again in this drain.
        if (outcome === "lost" || outcome === "waiting") lost.push(job.id);
        else result[outcome] += 1;
      }
      await logBlockedSenders(deps);
    });
    return result;
  } finally {
    draining.delete(deps.db);
  }
}
