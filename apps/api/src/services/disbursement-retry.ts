import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Address, PublicClient } from "viem";
import type { Sender } from "../chain/config";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { applications, fiatLedger, relayerJobs } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import {
  type AbiRef,
  abiOf,
  decodeArgs,
  enqueue,
  type JobKind,
} from "../relayer/jobs";
import { audit } from "./audit";
import { changeExecuting } from "./pool-changes";
import { assertCanDisburse, quote } from "./terms";
import { payoutLockOf } from "./withdrawals";

export interface RetryContext {
  db: Db;
  clock: Clock;
  client: PublicClient;
}

/** The newest job of `kind` for the application, with how many there are. */
async function latestJob(
  tx: Db,
  applicationId: string,
  kind: JobKind,
): Promise<{
  job: typeof relayerJobs.$inferSelect | undefined;
  count: number;
}> {
  const jobs = await tx
    .select()
    .from(relayerJobs)
    .where(
      and(
        eq(relayerJobs.applicationId, applicationId),
        eq(relayerJobs.kind, kind),
      ),
    )
    .orderBy(desc(relayerJobs.createdAt), desc(relayerJobs.id));
  return { job: jobs[0], count: jobs.length };
}

/**
 * Queues the call again after the pool or the token reverted it, for an admin
 * who has seen why (the revert name is on the job).
 *
 * - An `approved` application whose latest `disburse` job reverted: the pool's
 *   own checks are run again (see `assertCanDisburse`; 409 with their codes),
 *   then `disburse` is queued under an attempt-suffixed key.
 * - An `active` application whose latest `burnFrom` job reverted, before the
 *   borrower was credited: the same burn is queued again.
 *
 * A `disburse` retry also waits while a change of the off-ramp is being
 * executed: 409 `INVALID_STATUS`, and the resume after an unpause skips it the
 * same way. Anything else (nothing reverted, a job still on its way, another status) is
 * 409 `INVALID_STATUS`; 404 for an unknown application.
 */
export async function retryDisbursement(
  ctx: RetryContext,
  input: { applicationId: string; adminUserId: string | null },
): Promise<{ jobId: string; kind: JobKind }> {
  const [application] = await ctx.db
    .select()
    .from(applications)
    .where(eq(applications.id, input.applicationId));
  if (!application) throw new NotFound();
  const kind: JobKind | undefined =
    application.status === "approved"
      ? "disburse"
      : application.status === "active"
        ? "burnFrom"
        : undefined;
  if (!kind) throw new ApiError(409, "INVALID_STATUS");

  // The chain is asked before the transaction, which must not wait on it.
  if (kind === "disburse") {
    const { terms, pool, governance, approvedAt } = await quote(
      ctx,
      application,
    );
    await assertCanDisburse(ctx.client, {
      pool,
      governance,
      principal: terms.principal,
      approvedAt,
    });
  }

  return ctx.db.transaction(async (tx) => {
    // Before the retry's own lock, as the change sweep orders them.
    if (kind === "disburse")
      await tx.execute(payoutLockOf(application.koperasiId));
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`retry:${application.id}`}))`,
    );
    const [current] = await tx
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, application.id));
    if (current?.status !== application.status) {
      throw new ApiError(409, "INVALID_STATUS");
    }
    // A change of the off-ramp is being executed: a retry would pay out to the
    // old off-ramp or the new one by the luck of the order, so it waits (409).
    if (
      kind === "disburse" &&
      (await changeExecuting(tx, application.koperasiId, ["SetOffRamp"]))
    ) {
      throw new ApiError(409, "INVALID_STATUS");
    }
    const { job, count } = await latestJob(tx, application.id, kind);
    if (job?.status !== "reverted") throw new ApiError(409, "INVALID_STATUS");
    if (kind === "burnFrom") {
      const [credited] = await tx
        .select({ id: fiatLedger.id })
        .from(fiatLedger)
        .innerJoin(relayerJobs, eq(relayerJobs.id, fiatLedger.relayerJobId))
        .where(
          and(
            eq(relayerJobs.applicationId, application.id),
            // A later QRIS split books its own rows on the same application.
            inArray(fiatLedger.kind, ["disbursement", "disbursement_escrow"]),
          ),
        )
        .limit(1);
      if (credited) throw new ApiError(409, "INVALID_STATUS");
    }
    const retry = await enqueue(tx, {
      kind,
      idempotencyKey: `${kind === "disburse" ? "disburse" : "burn"}:${application.id}:retry:${count}`,
      // The same call, from the same sender: only the key is new.
      sender: job.sender as Sender,
      address: job.toAddress as Address,
      abi: job.abiRef as AbiRef,
      functionName: job.functionName,
      args: decodeArgs(abiOf(job.abiRef), job.functionName, job.args),
      applicationId: application.id,
    });
    await audit(tx, {
      actorUserId: input.adminUserId,
      action: "loan.disbursement_retried",
      objectType: "application",
      objectId: application.id,
      meta: { applicationId: application.id, kind, jobId: retry.id },
    });
    return { jobId: retry.id, kind };
  });
}
