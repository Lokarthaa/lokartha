import { koperasiPoolAbi, koperasiPoolFactoryAbi } from "@lokartha/shared";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  type Log,
  type PublicClient,
  parseEventLogs,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import {
  applications,
  koperasi,
  poolPauseEvents,
  relayerJobs,
} from "../db/schema";
import { ApiError } from "../errors";
import { logger } from "../logger";
import { audit } from "./audit";
import { retryDisbursement } from "./disbursement-retry";
import { notifyPoolSigners } from "./notifier";
import { poolOf } from "./pool-gate";
import { simDayOf } from "./withdrawals";

export type PauseAction = "pause" | "unpause";
export type PauseRow = typeof poolPauseEvents.$inferSelect;

/** What a pause is about: one koperasi's pool, or every pool through the factory. */
export type PauseTarget =
  | { scope: "pool"; koperasi: { id: string; name: string } }
  | { scope: "global" };

export interface PauseContext {
  db: Db;
  client: PublicClient;
  clock: Clock;
  config: Pick<ApiConfig, "chain">;
}

/** What the admin's wallet needs to send the pause or unpause transaction. */
export interface PauseTransaction {
  to: Address;
  data: Hex;
  chainId: number;
  /** Plain Indonesian, for the person who confirms it in their wallet. */
  summary: string;
}

const NoMatchingEvent = (): ApiError =>
  new ApiError(422, "NO_MATCHING_ONCHAIN_EVENT");

const factoryOf = (config: Pick<ApiConfig, "chain">): Address =>
  getAddress(config.chain.deployments.factory);

/** The contract the call goes to: the koperasi's pool, or the factory. */
async function addressOf(
  ctx: Pick<PauseContext, "db" | "config">,
  target: PauseTarget,
): Promise<Address> {
  return target.scope === "global"
    ? factoryOf(ctx.config)
    : (await poolOf(ctx.db, target.koperasi.id)).pool;
}

function calldataOf(scope: PauseTarget["scope"], action: PauseAction): Hex {
  if (scope === "pool") {
    return encodeFunctionData({
      abi: koperasiPoolAbi,
      functionName: action,
    });
  }
  return encodeFunctionData({
    abi: koperasiPoolFactoryAbi,
    functionName: action === "pause" ? "pauseAll" : "unpauseAll",
  });
}

/** Whether `logs` hold the event that proves the call was made: from the contract itself, since another can log any event. */
function announced(
  scope: PauseTarget["scope"],
  action: PauseAction,
  address: Address,
  logs: readonly Log[],
): boolean {
  const own = logs.filter((log) => getAddress(log.address) === address);
  const found =
    scope === "pool"
      ? parseEventLogs({
          abi: koperasiPoolAbi,
          eventName: action === "pause" ? "PoolPaused" : "PoolUnpaused",
          logs: own,
        })
      : parseEventLogs({
          abi: koperasiPoolFactoryAbi,
          eventName: action === "pause" ? "GlobalPaused" : "GlobalUnpaused",
          logs: own,
        });
  return found.length > 0;
}

/**
 * Whether the chain still shows what the call did. A pause shows as a paused
 * pool (or factory). An unpause shows as the flag it clears being clear: for a
 * pool that is a pool not paused, or paused only by the global flag; while the
 * global flag is up the pool's own cannot be read, and the call is taken as
 * it was.
 */
async function effectHolds(
  ctx: Pick<PauseContext, "client" | "config">,
  target: PauseTarget,
  action: PauseAction,
  address: Address,
): Promise<boolean> {
  const globalPaused = await ctx.client.readContract({
    address: factoryOf(ctx.config),
    abi: koperasiPoolFactoryAbi,
    functionName: "globalPaused",
  });
  if (target.scope === "global") return globalPaused === (action === "pause");
  const paused = await ctx.client.readContract({
    address,
    abi: koperasiPoolAbi,
    functionName: "paused",
  });
  return action === "pause" ? paused : globalPaused || !paused;
}

/** Serialises the preparation and the recording of one kind of pause of one target. */
const lockOf = (
  target: PauseTarget,
  action: PauseAction,
): ReturnType<typeof sql> =>
  sql`select pg_advisory_xact_lock(hashtext(${`pause:${target.scope === "pool" ? target.koperasi.id : "global"}:${action}`}))`;

/** The rows of a target and an action: a koperasi's, or the global ones. */
const aboutTarget = (target: PauseTarget, action: PauseAction) =>
  and(
    eq(poolPauseEvents.scope, target.scope),
    target.scope === "pool"
      ? eq(poolPauseEvents.koperasiId, target.koperasi.id)
      : isNull(poolPauseEvents.koperasiId),
    eq(poolPauseEvents.action, action),
  );

const SUMMARIES = {
  pool: {
    pause: (name: string): string =>
      `Jeda pool koperasi ${name}. Pengajuan, persetujuan, pencairan, dan penarikan baru ditahan; pembayaran tetap berjalan. Kirim transaksi ini dari wallet admin Lokartha.`,
    unpause: (name: string): string =>
      `Cabut jeda pool koperasi ${name}. Jeda untuk semua pool, bila sedang berlaku, tetap berlaku. Kirim transaksi ini dari wallet admin Lokartha.`,
  },
  global: {
    pause: (): string =>
      "Jeda semua pool koperasi. Pengajuan, persetujuan, pencairan, dan penarikan baru ditahan di semua koperasi; pembayaran tetap berjalan. Kirim transaksi ini dari wallet admin Lokartha.",
    unpause: (): string =>
      "Cabut jeda untuk semua pool koperasi. Pool yang dijeda sendiri tetap dijeda sampai jedanya dicabut. Kirim transaksi ini dari wallet admin Lokartha.",
  },
} as const;

/**
 * Builds the call the Lokartha admin's own wallet sends to pause or unpause
 * one koperasi's pool, or every pool, and remembers the hash of its input:
 * only a transaction with exactly this input is accepted afterwards. A call
 * of the same kind prepared earlier and never recorded is discarded (it may
 * still be adopted if its transaction mines later, see `confirmPause`).
 * 409 `POOL_NOT_READY` for a koperasi without a pool.
 */
export async function preparePause(
  ctx: Pick<PauseContext, "db" | "config" | "client">,
  target: PauseTarget,
  action: PauseAction,
  actorUserId: string,
): Promise<PauseTransaction> {
  const to = await addressOf(ctx, target);
  const data = calldataOf(target.scope, action);
  const koperasiId = target.scope === "pool" ? target.koperasi.id : null;
  // The chain's clock, to tell later whether a transaction came before this call.
  const { timestamp } = await ctx.client.getBlock();
  await ctx.db.transaction(async (tx) => {
    await tx.execute(lockOf(target, action));
    await tx
      .update(poolPauseEvents)
      .set({ status: "discarded" })
      .where(
        and(
          aboutTarget(target, action),
          eq(poolPauseEvents.status, "prepared"),
        ),
      );
    const [row] = await tx
      .insert(poolPauseEvents)
      .values({
        scope: target.scope,
        koperasiId,
        action,
        calldataHash: keccak256(data),
        preparedBy: actorUserId,
        preparedAtChain: new Date(Number(timestamp) * 1000),
      })
      .returning({ id: poolPauseEvents.id });
    if (!row) throw new Error("pause insert returned no row");
    await audit(tx, {
      actorUserId,
      action: "pool_pause.transaction_prepared",
      objectType: "pool_pause_event",
      objectId: row.id,
      meta: { scope: target.scope, koperasiId, action },
    });
  });
  return {
    to,
    data,
    chainId: ctx.config.chain.chainId,
    summary:
      target.scope === "pool"
        ? SUMMARIES.pool[action](target.koperasi.name)
        : SUMMARIES.global[action](),
  };
}

/** The event whose transaction is `txHash`, if one was recorded. */
async function recordedBy(db: Db, txHash: Hex): Promise<PauseRow | undefined> {
  const [found] = await db
    .select()
    .from(poolPauseEvents)
    .where(eq(poolPauseEvents.txHash, txHash));
  return found;
}

/** How far before its preparation (the chain's clock) a transaction may be mined and still be taken for the call. */
const PREPARE_TOLERANCE_MS = 5 * 60_000;

/**
 * The koperasi told of a confirmed event, with their pools: for a pause, the
 * koperasi it is about (every koperasi with a pool for a global one). For an
 * unpause only those whose pool now reads as running: a pool's own unpause
 * under the global pause, or a global unpause over a pool paused on its own,
 * announces nothing, since service has not resumed there.
 */
async function koperasiToTell(
  ctx: Pick<PauseContext, "db" | "client">,
  target: PauseTarget,
  action: PauseAction,
  address: Address,
): Promise<{ id: string; pool: Address }[]> {
  const affected =
    target.scope === "pool"
      ? [{ id: target.koperasi.id, pool: address }]
      : (
          await ctx.db
            .select({ id: koperasi.id, pool: koperasi.poolAddress })
            .from(koperasi)
            .where(isNotNull(koperasi.poolAddress))
            .orderBy(koperasi.id)
        ).flatMap((row) =>
          row.pool ? [{ id: row.id, pool: getAddress(row.pool) }] : [],
        );
  if (action === "pause") return affected;
  const running = await Promise.all(
    affected.map(async ({ pool }) => {
      const paused = await ctx.client.readContract({
        address: pool,
        abi: koperasiPoolAbi,
        functionName: "paused",
      });
      return !paused;
    }),
  );
  return affected.filter((_, index) => running[index]);
}

/**
 * Queues `disburse` again for the approved loans of `koperasiIds` whose last
 * disbursement reverted because the pool was paused (the same path as the
 * admin's retry, audited as the system). A loan that cannot go out now is
 * left for the admin: it is logged and the others go on.
 */
async function resumeDisbursements(
  ctx: Pick<PauseContext, "db" | "client" | "clock">,
  koperasiIds: readonly string[],
): Promise<void> {
  if (koperasiIds.length === 0) return;
  const jobs = await ctx.db
    .select({
      applicationId: relayerJobs.applicationId,
      status: relayerJobs.status,
      lastError: relayerJobs.lastError,
    })
    .from(relayerJobs)
    .innerJoin(applications, eq(applications.id, relayerJobs.applicationId))
    .where(
      and(
        inArray(applications.koperasiId, [...koperasiIds]),
        eq(applications.status, "approved"),
        eq(relayerJobs.kind, "disburse"),
      ),
    )
    .orderBy(desc(relayerJobs.createdAt), desc(relayerJobs.id));
  // Only a loan whose latest disbursement is the one that reverted for the pause.
  const latest = new Map<string, (typeof jobs)[number]>();
  for (const job of jobs) {
    if (job.applicationId && !latest.has(job.applicationId)) {
      latest.set(job.applicationId, job);
    }
  }
  const stuck = [...latest.values()]
    .filter((job) => job.status === "reverted" && job.lastError === "Paused")
    .map((job) => ({ id: job.applicationId as string }));
  for (const { id } of stuck) {
    try {
      await retryDisbursement(ctx, { applicationId: id, adminUserId: null });
    } catch (error) {
      logger.warn("disbursement_resume_failed", {
        applicationId: id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

/**
 * Accepts the admin's own pause or unpause transaction: it must have
 * succeeded, been sent to this koperasi's pool (or the factory, for a global
 * one) with exactly the input prepared for it, the contract itself must have
 * announced it, and the chain must still show its effect (409 `STALE_DATA`
 * for a pause lifted since, or an unpause undone). The event is then
 * `confirmed`, and every signer of the koperasi (of every koperasi with a pool
 * for a global one) is told, under the event's own id: each pause and each
 * unpause gets its own notice.
 *
 * The row is the prepared call that matches, `prepared` or `discarded` (the
 * transaction of a call replaced by a later preparation may still mine); the
 * newest one wins.
 *
 * The same transaction again returns the event it recorded; one recorded for
 * another koperasi or another action is 409 `PAUSE_TX_USED`. Any other
 * mismatch is 422 `NO_MATCHING_ONCHAIN_EVENT`.
 */
export async function confirmPause(
  ctx: PauseContext,
  target: PauseTarget,
  action: PauseAction,
  txHash: Hex,
  actorUserId: string,
): Promise<PauseRow> {
  const { db, client, clock } = ctx;
  const hash = txHash.toLowerCase() as Hex;
  const koperasiId = target.scope === "pool" ? target.koperasi.id : null;
  const known = (found: PauseRow | undefined): PauseRow | undefined => {
    if (!found) return undefined;
    if (
      found.scope !== target.scope ||
      found.koperasiId !== koperasiId ||
      found.action !== action
    ) {
      throw new ApiError(409, "PAUSE_TX_USED");
    }
    return found;
  };
  const before = known(await recordedBy(db, hash));
  if (before) return before;

  const address = await addressOf(ctx, target);
  const receipt = await client
    .getTransactionReceipt({ hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) {
        throw NoMatchingEvent();
      }
      throw error;
    });
  const transaction = await client
    .getTransaction({ hash })
    .catch((error: unknown) => {
      if (error instanceof TransactionNotFoundError) throw NoMatchingEvent();
      throw error;
    });
  if (
    receipt.status !== "success" ||
    !receipt.to ||
    !transaction.to ||
    getAddress(receipt.to) !== address ||
    getAddress(transaction.to) !== address
  ) {
    throw NoMatchingEvent();
  }
  if (!announced(target.scope, action, address, receipt.logs)) {
    throw NoMatchingEvent();
  }
  const mined = await client.getBlock({ blockNumber: receipt.blockNumber });
  const minedMs = Number(mined.timestamp) * 1000;
  const matching = await db
    .select()
    .from(poolPauseEvents)
    .where(
      and(
        aboutTarget(target, action),
        inArray(poolPauseEvents.status, ["prepared", "discarded"]),
        eq(poolPauseEvents.calldataHash, keccak256(transaction.input)),
      ),
    )
    .orderBy(desc(poolPauseEvents.createdAt), desc(poolPauseEvents.id));
  if (matching.length === 0) throw NoMatchingEvent();
  // The call prepared before the transaction was mined (a little leeway for the clocks): the newest of those.
  // One mined well before every matching preparation is an older call's, and is not recorded now.
  const prepared = matching.find(
    (row) =>
      !row.preparedAtChain ||
      row.preparedAtChain.getTime() <= minedMs + PREPARE_TOLERANCE_MS,
  );
  if (!prepared) throw new ApiError(409, "STALE_DATA");
  // The transaction may be old: what it did must still show.
  if (!(await effectHolds(ctx, target, action, address))) {
    throw new ApiError(409, "STALE_DATA");
  }

  const told = await koperasiToTell(ctx, target, action, address);
  let recorded: PauseRow;
  try {
    recorded = await db.transaction(async (tx) => {
      await tx.execute(lockOf(target, action));
      const [moved] = await tx
        .update(poolPauseEvents)
        .set({
          status: "confirmed",
          txHash: hash,
          confirmedAt: new Date(clock.nowMs()),
          recordedAt: sql`now()`,
        })
        .where(
          and(
            eq(poolPauseEvents.id, prepared.id),
            inArray(poolPauseEvents.status, ["prepared", "discarded"]),
          ),
        )
        .returning();
      if (!moved) {
        // Another request recorded it first: that is the answer, for the same transaction.
        const winner = known(await recordedBy(tx, hash));
        if (winner) return winner;
        throw new ApiError(409, "INVALID_STATUS");
      }
      await audit(tx, {
        actorUserId,
        action: "pool_pause.confirmed",
        objectType: "pool_pause_event",
        objectId: moved.id,
        meta: { scope: target.scope, koperasiId, action },
      });
      const kind = action === "pause" ? "pool_paused" : "pool_unpaused";
      for (const { id } of told) {
        await notifyPoolSigners(tx, {
          koperasiId: id,
          kind,
          subjectId: moved.id,
          simDay: simDayOf(clock),
          payload: {},
        });
      }
      return moved;
    });
  } catch (error) {
    if (isUniqueViolation(error, ["pool_pause_events_tx_hash_unique"])) {
      // Another request recorded this very transaction: that is the answer when it is for the same event.
      const winner = known(await recordedBy(db, hash));
      if (winner) return winner;
      throw new ApiError(409, "PAUSE_TX_USED");
    }
    throw error;
  }
  if (action === "unpause") {
    await resumeDisbursements(
      ctx,
      told.map(({ id }) => id),
    );
  }
  return recorded;
}
