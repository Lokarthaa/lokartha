import { randomUUID } from "node:crypto";
import { fromUnits, koperasiPoolAbi, toUnits } from "@lokartha/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type Address, getAddress, type PublicClient } from "viem";
import type { ApplicationRow } from "../auth/guards";
import { loanIdOf } from "../chain/ids";
import type { Db } from "../db/client";
import {
  applications,
  fiatAccounts,
  koperasi,
  relayerJobs,
  repayments,
} from "../db/schema";
import { ApiError, NotFound } from "../errors";
import {
  type FiatBridge,
  REPAYMENT_KIND,
  repaymentRefOf,
} from "../fiat/bridge";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";

export const MIN_REPAYMENT = 1;
export const MAX_REPAYMENT = 1_000_000_000_000;

/** `LoanStatus.Active` and `Restructured`: the loan is live. */
export const LIVE_CHAIN_STATUSES: readonly number[] = [6, 7];

/** The `LoanStatus` values that take a payment: live, Defaulted and WrittenOff (PRD 7.5). */
export const PAYABLE_CHAIN_STATUSES: readonly number[] = [
  ...LIVE_CHAIN_STATUSES,
  9,
  10,
];

export interface PaymentContext {
  db: Db;
  client: PublicClient;
  /** The `MockIDRX` the repayment is minted with. */
  token: Address;
}

export interface RepaymentView {
  id: string;
  /** Rupiah. */
  amount: number;
  source: string;
  status: string;
  jobId: string | null;
  /** Why the chain refused it, for a rejected payment. */
  lastError: string | null;
}

/**
 * Marks as `rejected` the payments of a borrower whose mint the chain
 * reverted, which frees what they held. A reverted job is final: nothing was
 * minted and nothing was moved. Run it under the borrower's account lock.
 */
export async function rejectReverted(
  tx: Db,
  borrowerId: string,
): Promise<void> {
  await tx
    .update(repayments)
    .set({ status: "rejected" })
    .where(
      and(
        eq(repayments.status, "minting"),
        inArray(
          repayments.relayerJobId,
          tx
            .select({ id: relayerJobs.id })
            .from(relayerJobs)
            .where(eq(relayerJobs.status, "reverted")),
        ),
        inArray(
          repayments.applicationId,
          tx
            .select({ id: applications.id })
            .from(applications)
            .where(eq(applications.borrowerId, borrowerId)),
        ),
      ),
    );
}

/** The same lock the ledger takes for the borrower's account, so a payment and an entry never interleave. */
export const lockBorrowerAccount = (tx: Db, borrowerId: string) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`fiat:borrower:${borrowerId}`}))`,
  );

const sumOf = (amount: ReturnType<typeof sql<number>>) =>
  sql<number>`coalesce(sum(${amount}), 0)::bigint`.mapWith(Number);

/** What the payments of a loan still on their way to the chain will pay, in Rupiah. */
export async function inFlightAmount(
  tx: Db,
  applicationId: string,
): Promise<number> {
  const [row] = await tx
    .select({ total: sumOf(sql`${repayments.amount}`) })
    .from(repayments)
    .where(
      and(
        eq(repayments.applicationId, applicationId),
        eq(repayments.status, "minting"),
      ),
    );
  return row?.total ?? 0;
}

export type RepaymentOrigin =
  | { source: "va_manual" }
  /** `simDay` is the number of days since the epoch (UTC). */
  | { source: "qris_split"; simDay: number };

/**
 * Records a `minting` repayment of `amount` Rupiah and queues the bridge's
 * `mintToPool(Repayment)` for it, in the caller's transaction. Nothing moves
 * in the ledger until the chain confirms the job.
 */
export async function queueRepayment(
  tx: Db,
  input: {
    application: Pick<ApplicationRow, "id" | "applicationRef">;
    pool: Address;
    token: Address;
    amount: number;
    origin: RepaymentOrigin;
  },
): Promise<{ repaymentId: string; jobId: string }> {
  const { application, pool, token, amount, origin } = input;
  const repaymentId = randomUUID();
  await tx.insert(repayments).values({
    id: repaymentId,
    applicationId: application.id,
    source: origin.source,
    amount,
    paymentRef: repaymentRefOf(repaymentId),
    status: "minting",
    ...(origin.source === "qris_split" ? { simDay: origin.simDay } : {}),
  });
  const job = await enqueue(tx, {
    kind: "mintToPool",
    idempotencyKey: `repay:${repaymentId}`,
    sender: "bridge",
    address: token,
    abi: "mockIdrx",
    functionName: "mintToPool",
    args: [
      pool,
      toUnits(amount),
      REPAYMENT_KIND,
      repaymentRefOf(repaymentId),
      loanIdOf(application.applicationRef),
    ],
    applicationId: application.id,
  });
  await tx
    .update(repayments)
    .set({ relayerJobId: job.id })
    .where(eq(repayments.id, repaymentId));
  return { repaymentId, jobId: job.id };
}

/**
 * A borrower pays from their Rupiah account. Nothing moves yet: the bridge's
 * `mintToPool(Repayment)` is queued, and the account is debited and the escrow
 * credited only when the chain confirms it. What a manual payment on its way
 * will take is held against the borrower's balance meanwhile, and what any
 * payment on its way will pay is held against what the loan owes, so a second
 * request cannot spend or pay the same twice.
 *
 * 409 `INVALID_STATUS` unless the loan on chain takes payments (live,
 * Defaulted or WrittenOff), 422 `REPAYMENT_EXCEEDS_DUE` for more than the loan
 * still owes, 409 `INSUFFICIENT_BALANCE` for more than the available balance.
 */
export async function requestPayment(
  ctx: PaymentContext,
  input: { application: ApplicationRow; userId: string; amount: number },
): Promise<{ repaymentId: string; jobId: string }> {
  const { application, amount } = input;
  const [row] = await ctx.db
    .select({ pool: koperasi.poolAddress })
    .from(koperasi)
    .where(eq(koperasi.id, application.koperasiId));
  if (!row?.pool) throw new ApiError(409, "POOL_NOT_READY");
  const pool = getAddress(row.pool);
  const loanId = loanIdOf(application.applicationRef);

  return ctx.db.transaction(async (tx) => {
    await lockBorrowerAccount(tx, application.borrowerId);
    await rejectReverted(tx, application.borrowerId);

    // What is on its way is read before the chain: a payment that confirms in
    // between is then counted twice (a refusal), never missed.
    const onItsWay = await inFlightAmount(tx, application.id);
    const [held] = await tx
      .select({ total: sumOf(sql`${repayments.amount}`) })
      .from(repayments)
      .innerJoin(applications, eq(applications.id, repayments.applicationId))
      .where(
        and(
          eq(applications.borrowerId, application.borrowerId),
          eq(repayments.source, "va_manual"),
          eq(repayments.status, "minting"),
        ),
      );
    const loan = await ctx.client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "getLoan",
      args: [loanId],
    });
    if (!PAYABLE_CHAIN_STATUSES.includes(loan.status)) {
      throw new ApiError(409, "INVALID_STATUS");
    }
    const owed = fromUnits(loan.totalDue - loan.paid) - onItsWay;
    if (amount > owed) throw new ApiError(422, "REPAYMENT_EXCEEDS_DUE");

    const [account] = await tx
      .select({ balance: fiatAccounts.balance })
      .from(fiatAccounts)
      .where(eq(fiatAccounts.borrowerId, application.borrowerId));
    const available = (account?.balance ?? 0) - (held?.total ?? 0);
    if (amount > available) throw new ApiError(409, "INSUFFICIENT_BALANCE");

    const { repaymentId, jobId } = await queueRepayment(tx, {
      application,
      pool,
      token: ctx.token,
      amount,
      origin: { source: "va_manual" },
    });
    await audit(tx, {
      actorUserId: input.userId,
      action: "repayment.requested",
      objectType: "repayment",
      objectId: repaymentId,
      meta: { applicationId: application.id, amount, jobId },
    });
    return { repaymentId, jobId };
  });
}

/**
 * A payment of the application, as it stands. Asking also marks the borrower's
 * payments whose mint the chain reverted as `rejected` (404 for any other
 * payment).
 */
export async function repaymentOf(
  db: Db,
  application: ApplicationRow,
  repaymentId: string,
): Promise<RepaymentView> {
  return db.transaction(async (tx) => {
    await lockBorrowerAccount(tx, application.borrowerId);
    await rejectReverted(tx, application.borrowerId);
    const [row] = await tx
      .select({
        id: repayments.id,
        amount: repayments.amount,
        source: repayments.source,
        status: repayments.status,
        jobId: repayments.relayerJobId,
        jobError: relayerJobs.lastError,
      })
      .from(repayments)
      .leftJoin(relayerJobs, eq(relayerJobs.id, repayments.relayerJobId))
      .where(
        and(
          eq(repayments.id, repaymentId),
          eq(repayments.applicationId, application.id),
        ),
      );
    if (!row) throw new NotFound();
    const { jobError, ...view } = row;
    return {
      ...view,
      lastError: view.status === "rejected" ? jobError : null,
    };
  });
}

/**
 * Runs when the bridge's `mintToPool(Repayment)` is confirmed: the ledger
 * moves if and only if the fiat bridge finds the token's mint and the pool's
 * `LoanRepaid` of this very payment in the receipt. The payment is then
 * settled, and the loan repaid when the pool says it is (`LoanFullyRepaid`).
 */
export const repaymentConfirmed =
  (bridge: FiatBridge): JobHandler =>
  async (tx, job) => {
    const credit = await bridge.creditRepayment(tx, job.id);
    const [settled] = await tx
      .update(repayments)
      .set({ status: "settled" })
      .where(
        and(
          eq(repayments.id, credit.repaymentId),
          eq(repayments.status, "minting"),
        ),
      )
      .returning({ id: repayments.id });
    if (!settled) throw new Error("repayment job has no minting repayment");
    await audit(tx, {
      actorUserId: null,
      action: "repayment.settled",
      objectType: "repayment",
      objectId: credit.repaymentId,
      meta: {
        applicationId: credit.applicationId,
        jobId: job.id,
        ledgerIds: credit.ledger.map((row) => row.id),
      },
    });
    if (!credit.fullyRepaid) return;
    const [repaid] = await tx
      .update(applications)
      .set({ status: "repaid" })
      .where(
        and(
          eq(applications.id, credit.applicationId),
          inArray(applications.status, ["active", "restructured"]),
        ),
      )
      .returning({ id: applications.id });
    if (!repaid) throw new Error("repaid an application that is not live");
    await audit(tx, {
      actorUserId: null,
      action: "loan.repaid",
      objectType: "application",
      objectId: credit.applicationId,
      meta: { applicationId: credit.applicationId, jobId: job.id },
    });
  };
