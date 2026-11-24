import { toUnits } from "@lokartha/shared";
import { eq, sql } from "drizzle-orm";
import { type Address, getAddress, zeroHash } from "viem";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import { fiatDeposits, koperasi, relayerJobs } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { DEPOSIT_KIND, depositRefOf, type FiatBridge } from "../fiat/bridge";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";

export const MIN_DEPOSIT = 1;
export const MAX_DEPOSIT = 1_000_000_000_000;

export interface RecordedDeposit {
  id: string;
  koperasiId: string;
  /** Rupiah. */
  amount: number;
  ref: string;
  status: string;
}

/**
 * Records a cash deposit to a koperasi's virtual account, pending until an
 * admin settles it. The bank's `ref` is never recorded twice (409
 * `DEPOSIT_DUPLICATE`).
 */
export async function recordDeposit(
  db: Db,
  input: {
    koperasiId: string;
    userId: string;
    amount: number;
    ref: string;
    /** Now by the app's clock, which is the simulated one when the app runs it. */
    at: Date;
  },
): Promise<RecordedDeposit> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(fiatDeposits)
        .values({
          koperasiId: input.koperasiId,
          amount: input.amount,
          ref: input.ref,
          recordedBy: input.userId,
          recordedSimAt: input.at,
        })
        .returning({
          id: fiatDeposits.id,
          koperasiId: fiatDeposits.koperasiId,
          amount: fiatDeposits.amount,
          ref: fiatDeposits.ref,
          status: fiatDeposits.status,
        });
      if (!row) throw new Error("deposit insert returned no row");
      await audit(tx, {
        actorUserId: input.userId,
        action: "deposit.recorded",
        objectType: "deposit",
        objectId: row.id,
        meta: { koperasiId: row.koperasiId, amount: row.amount },
      });
      return row;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ApiError(409, "DEPOSIT_DUPLICATE");
    throw error;
  }
}

/**
 * Settles a pending deposit: the bridge's `mintToPool(Deposit)` is queued, and
 * the koperasi's virtual account is credited when it is confirmed. Settling
 * again while that job is on its way returns the same job.
 *
 * 404 for an unknown deposit, 409 `POOL_NOT_READY` for a koperasi without a
 * pool, 409 `INVALID_STATUS` for a deposit that is settled or rejected
 * already. A deposit whose mint reverted on chain (its reference was used
 * there already, say) is marked `rejected` by the settlement that finds out,
 * and answers 409 from then on.
 */
export async function settleDeposit(
  db: Db,
  input: { depositId: string; adminUserId: string; token: Address },
): Promise<{ jobId: string }> {
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`deposit:${input.depositId}`}))`,
    );
    const [deposit] = await tx
      .select({
        id: fiatDeposits.id,
        koperasiId: fiatDeposits.koperasiId,
        amount: fiatDeposits.amount,
        ref: fiatDeposits.ref,
        status: fiatDeposits.status,
        jobStatus: relayerJobs.status,
        pool: koperasi.poolAddress,
      })
      .from(fiatDeposits)
      .innerJoin(koperasi, eq(koperasi.id, fiatDeposits.koperasiId))
      .leftJoin(relayerJobs, eq(relayerJobs.id, fiatDeposits.settleJobId))
      .where(eq(fiatDeposits.id, input.depositId));
    if (!deposit) throw new NotFound();
    if (deposit.status !== "pending") throw new ApiError(409, "INVALID_STATUS");
    if (deposit.jobStatus === "reverted") {
      await tx
        .update(fiatDeposits)
        .set({ status: "rejected" })
        .where(eq(fiatDeposits.id, deposit.id));
      await audit(tx, {
        actorUserId: input.adminUserId,
        action: "deposit.rejected",
        objectType: "deposit",
        objectId: deposit.id,
        meta: { koperasiId: deposit.koperasiId },
      });
      return "rejected" as const;
    }
    if (!deposit.pool) throw new ApiError(409, "POOL_NOT_READY");

    const pool: Address = getAddress(deposit.pool);
    const job = await enqueue(tx, {
      kind: "mintToPool",
      idempotencyKey: `deposit:${deposit.id}`,
      sender: "bridge",
      address: input.token,
      abi: "mockIdrx",
      functionName: "mintToPool",
      args: [
        pool,
        toUnits(deposit.amount),
        DEPOSIT_KIND,
        depositRefOf(deposit.ref),
        zeroHash,
      ],
      koperasiId: deposit.koperasiId,
    });
    await tx
      .update(fiatDeposits)
      .set({ settleJobId: job.id })
      .where(eq(fiatDeposits.id, deposit.id));
    await audit(tx, {
      actorUserId: input.adminUserId,
      action: "deposit.settling",
      objectType: "deposit",
      objectId: deposit.id,
      meta: { koperasiId: deposit.koperasiId, jobId: job.id },
    });
    return { jobId: job.id };
  });
  // Outside the transaction, which must keep the rejection it just recorded.
  if (outcome === "rejected") throw new ApiError(409, "INVALID_STATUS");
  return outcome;
}

/**
 * Runs when the bridge's `mintToPool` is confirmed: the koperasi's virtual
 * account is credited, if and only if the fiat bridge finds the mint event of
 * this very deposit in the receipt. The deposit is then settled.
 */
export const depositConfirmed =
  (bridge: FiatBridge): JobHandler =>
  async (tx, job) => {
    const row = await bridge.creditDeposit(tx, job.id);
    const [settled] = await tx
      .update(fiatDeposits)
      .set({ status: "settled", settledAt: sql`now()` })
      .where(eq(fiatDeposits.settleJobId, job.id))
      .returning({ id: fiatDeposits.id });
    if (!settled) throw new Error("deposit job has no deposit");
    await audit(tx, {
      actorUserId: null,
      action: "deposit.settled",
      objectType: "deposit",
      objectId: settled.id,
      meta: { ledgerId: row.id, jobId: job.id },
    });
  };
