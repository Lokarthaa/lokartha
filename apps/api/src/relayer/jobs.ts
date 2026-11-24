import {
  attestationRegistryAbi,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  mockIdrxAbi,
  poolGovernanceAbi,
} from "@lokartha/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  type Abi,
  type AbiParameter,
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  type PublicClient,
  parseEventLogs,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from "viem";
import type { Sender } from "../chain/config";
import type { Db } from "../db/client";
import { relayerJobs } from "../db/schema";

export type JobRow = typeof relayerJobs.$inferSelect;

/** What a job does. Later tasks extend the list with their own kinds. */
export const JOB_KINDS = [
  "record",
  "submit",
  "startReview",
  "approve",
  "reject",
  "reverify",
  "cancel",
  "restructure",
  "markDefault",
  "writeDown",
  "confirmTerms",
  "disburse",
  "burnFrom",
  "mintToPool",
  "requestWithdrawal",
  "executeWithdrawal",
  "cancelWithdrawal",
  "proposeChange",
  "executeChange",
  "cancelChange",
  "executeRecovery",
  "cancelRecovery",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * The ABIs a job may call, by the symbolic name stored in `abi_ref`. A raw
 * ABI is never stored, so a row cannot name an arbitrary interface.
 */
export const ABI_REFS = {
  koperasiPool: koperasiPoolAbi,
  governance: poolGovernanceAbi,
  factory: koperasiPoolFactoryAbi,
  attestationRegistry: attestationRegistryAbi,
  mockIdrx: mockIdrxAbi,
} as const satisfies Record<string, Abi>;
export type AbiRef = keyof typeof ABI_REFS;

/** The ABI behind a stored `abi_ref`. */
export function abiOf(ref: string): Abi {
  if (!Object.hasOwn(ABI_REFS, ref)) throw new Error(`unknown abi_ref ${ref}`);
  return ABI_REFS[ref as AbiRef];
}

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/** JSON for storage: bigints become decimal strings. */
export function toJson(value: unknown): Json {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toJson(item)]),
    );
  }
  if (value === undefined) return null;
  return value as Json;
}

/** The error fragments of all `ABI_REFS`, once per signature. */
const ALL_ERRORS: Abi = (() => {
  const bySignature = new Map<string, Abi[number]>();
  for (const abi of Object.values(ABI_REFS) as Abi[]) {
    for (const item of abi) {
      if (item.type !== "error") continue;
      const types = item.inputs.map((input) => input.type).join(",");
      bySignature.set(`${item.name}(${types})`, item);
    }
  }
  return [...bySignature.values()];
})();

/**
 * The ABI behind `ref` plus every error any known contract declares, for
 * decoding a revert. A pool call can revert inside another contract (the
 * governance, say), and its error is only a name if that ABI is known too.
 */
export function abiForSimulation(ref: string): Abi {
  return [...abiOf(ref), ...ALL_ERRORS];
}

const ARRAY_TYPE = /^(.*)\[\d*\]$/;
const INTEGER_TYPE = /^u?int\d*$/;

function revive(param: AbiParameter, value: unknown): unknown {
  const array = ARRAY_TYPE.exec(param.type);
  if (array) {
    if (!Array.isArray(value)) throw new Error("stored argument is not a list");
    const element = { ...param, type: array[1] } as AbiParameter;
    return value.map((item) => revive(element, item));
  }
  if (INTEGER_TYPE.test(param.type)) {
    if (typeof value !== "string" && typeof value !== "number") {
      throw new Error("stored integer argument is not a number");
    }
    return BigInt(value);
  }
  if (param.type === "tuple" && "components" in param) {
    const { components } = param;
    if (Array.isArray(value)) {
      return value.map((item, i) =>
        revive(components[i] as AbiParameter, item),
      );
    }
    const record = (value ?? {}) as Record<string, unknown>;
    return Object.fromEntries(
      components.map((component) => [
        component.name,
        revive(component, record[component.name ?? ""]),
      ]),
    );
  }
  return value;
}

/**
 * Restores the arguments `enqueue` stored: the ABI says which strings were
 * integers, so a real decimal string argument is never turned into a bigint.
 */
export function decodeArgs(
  abi: Abi,
  functionName: string,
  stored: unknown,
): unknown[] {
  if (!Array.isArray(stored))
    throw new Error("stored arguments are not a list");
  const fn = abi.find(
    (item) =>
      item.type === "function" &&
      item.name === functionName &&
      item.inputs.length === stored.length,
  );
  if (fn?.type !== "function") {
    throw new Error(`${functionName} is not in the ABI`);
  }
  return stored.map((value, i) => revive(fn.inputs[i] as AbiParameter, value));
}

/** The compact receipt kept on a confirmed job. Bigints are decimal strings. */
export interface JobReceipt {
  blockNumber: number;
  /** Timestamp of the block (epoch seconds), the chain's own clock. */
  blockTimestamp: number;
  status: "success" | "reverted";
  /**
   * Every log that matches an event of any ABI in `ABI_REFS`, decoded. A
   * transaction can emit events of several contracts (a token transfer and a
   * pool event, say), and a matching event name proves nothing about who
   * emitted it: a handler must check `address` before it trusts a log.
   */
  logs: { address: Address; eventName: string; args: Json }[];
}

/** The events of all `ABI_REFS`, once per signature. */
const ALL_EVENTS: Abi = (() => {
  const bySignature = new Map<string, Abi[number]>();
  for (const abi of Object.values(ABI_REFS) as Abi[]) {
    for (const item of abi) {
      if (item.type !== "event") continue;
      const types = item.inputs.map((input) => input.type).join(",");
      bySignature.set(`${item.name}(${types})`, item);
    }
  }
  return [...bySignature.values()];
})();

export function compactReceipt(
  receipt: TransactionReceipt,
  blockTimestamp: number,
): JobReceipt {
  const logs = parseEventLogs({ abi: ALL_EVENTS, logs: receipt.logs }).map(
    (log) => ({
      address: getAddress(log.address),
      eventName: log.eventName,
      args: toJson("args" in log ? log.args : {}),
    }),
  );
  return {
    blockNumber: Number(receipt.blockNumber),
    blockTimestamp,
    status: receipt.status,
    logs,
  };
}

export interface NewJob {
  kind: JobKind;
  /** Same key, same job: enqueueing it again changes nothing. */
  idempotencyKey: string;
  sender: Sender;
  address: Address;
  abi: AbiRef;
  functionName: string;
  args: readonly unknown[];
  applicationId?: string;
  koperasiId?: string;
}

/**
 * Queues a transaction. Call it with the DB transaction of the change that
 * triggers it, so the job exists exactly when the change does. A repeated
 * `idempotencyKey` returns the existing row.
 */
export async function enqueue(tx: Db, job: NewJob): Promise<JobRow> {
  // Fails here, inside the caller's transaction, rather than in the drain.
  encodeFunctionData({
    abi: abiOf(job.abi),
    functionName: job.functionName,
    args: job.args,
  });
  const [created] = await tx
    .insert(relayerJobs)
    .values({
      kind: job.kind,
      idempotencyKey: job.idempotencyKey,
      sender: job.sender,
      toAddress: getAddress(job.address),
      functionName: job.functionName,
      abiRef: job.abi,
      args: toJson(job.args),
      applicationId: job.applicationId ?? null,
      koperasiId: job.koperasiId ?? null,
      // Jobs of one transaction still keep their order.
      createdAt: sql`clock_timestamp()`,
    })
    .onConflictDoNothing({ target: relayerJobs.idempotencyKey })
    .returning();
  if (created) return created;
  const [existing] = await tx
    .select()
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, job.idempotencyKey));
  if (!existing) throw new Error("relayer job vanished after a key conflict");
  return existing;
}

/**
 * `last_error` of a job whose stored transaction can never be mined: its
 * nonce was used by a transaction that is not one of its own. The drain
 * records it only after the chain showed that, which is what lets
 * `requeueJob` sign the call again.
 */
export const NONCE_CONSUMED = "NonceConsumed";

/**
 * Puts a `failed`, `needs_reconcile` or `handler_failed` job back in the queue
 * with its attempts reset: the only way out of those states, for an admin who
 * has looked at it. A job that already holds a signed transaction keeps it, so
 * the retry broadcasts the same bytes; one whose transaction is mined (a
 * `handler_failed` job) finds its receipt and runs only the handler again.
 *
 * With `resign`, the job is requeued as a new call: its signed transaction,
 * hash and nonce are dropped, so it is signed again with a fresh nonce. That
 * is only allowed for a `needs_reconcile` job the drain has marked
 * `NONCE_CONSUMED` (the chain showed its nonce taken by another transaction
 * and no receipt for any of its hashes), because signing again anything that
 * might still be mined would send it twice. The receipts of all its stored
 * hashes are read again first (hence `client`): if any exists, the job is
 * requeued with its transaction kept, and the next drain confirms it.
 *
 * Returns the job, or undefined when it is in no state that can be requeued.
 */
export async function requeueJob(
  db: Db,
  id: string,
  options: { resign?: false } | { resign: true; client: PublicClient } = {},
): Promise<JobRow | undefined> {
  const requeue = {
    status: "queued",
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    updatedAt: sql`now()`,
  } as const;
  const keepTransaction = async (): Promise<JobRow | undefined> => {
    const [kept] = await db
      .update(relayerJobs)
      .set(requeue)
      .where(
        and(
          eq(relayerJobs.id, id),
          inArray(relayerJobs.status, [
            "failed",
            "needs_reconcile",
            "handler_failed",
          ]),
        ),
      )
      .returning();
    return kept;
  };
  if (!options.resign) return keepTransaction();

  const [job] = await db
    .select()
    .from(relayerJobs)
    .where(eq(relayerJobs.id, id));
  if (job?.status !== "needs_reconcile" || job.lastError !== NONCE_CONSUMED) {
    return undefined;
  }
  for (const hash of [job.txHash, ...job.supersededTxHashes]) {
    if (hash === null) continue;
    try {
      await options.client.getTransactionReceipt({ hash: hash as Hex });
      return keepTransaction();
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
    }
  }
  const [row] = await db
    .update(relayerJobs)
    .set({
      ...requeue,
      rawTx: null,
      txHash: null,
      nonce: null,
      supersededTxHashes: [],
    })
    .where(
      and(
        eq(relayerJobs.id, id),
        eq(relayerJobs.status, "needs_reconcile"),
        eq(relayerJobs.lastError, NONCE_CONSUMED),
        job.txHash === null
          ? isNull(relayerJobs.txHash)
          : eq(relayerJobs.txHash, job.txHash),
      ),
    )
    .returning();
  return row;
}
