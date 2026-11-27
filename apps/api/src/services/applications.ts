import { desc, eq } from "drizzle-orm";
import { getAddress, type PublicClient } from "viem";
import { loanIdOf } from "../chain/ids";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { applications, borrowers, koperasi } from "../db/schema";
import { ApiError } from "../errors";
import { newRef } from "../refs";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";
import { applicationPreimage, commit, consentPreimage } from "./commitments";
import { requireAllConsents } from "./consents";
import { kycStatus } from "./kyc";
import { assertNotPaused } from "./pool-gate";

/** The most applications a list returns. */
export const LIST_LIMIT = 100;

export const applicationColumns = {
  id: applications.id,
  applicationRef: applications.applicationRef,
  koperasiId: applications.koperasiId,
  amount: applications.amount,
  tenorWeeks: applications.tenorWeeks,
  purpose: applications.purpose,
  applicationDate: applications.applicationDate,
  status: applications.status,
};

export interface NewApplication {
  koperasiId: string;
  amount: number;
  tenorWeeks: number;
  purpose: string;
}

/** The UTC calendar date of `ms`, as `YYYY-MM-DD`. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Submit an application for an active member. It needs a verified eKYC and
 * both consents (the eKYC is reported first), and a koperasi whose pool is on
 * chain (409 `POOL_NOT_READY`) and is not paused (409 `POOL_PAUSED`). The
 * application, its two salted commitments,
 * the `KoperasiPool.submit` job and the audit row are written together.
 */
export async function submitApplication(
  ctx: {
    db: Db;
    config: Pick<ApiConfig, "columnKey">;
    /** Asked whether the koperasi's pool is paused. */
    client: PublicClient;
  },
  input: {
    userId: string;
    borrowerId: string;
    nowMs: number;
    application: NewApplication;
  },
): Promise<{
  id: string;
  applicationRef: string;
  status: string;
  applicationDate: string;
}> {
  const { db, config, client } = ctx;
  const { userId, borrowerId, nowMs, application } = input;
  // The pool refuses a submit while it is paused: say so now, not by a reverted
  // job. Asked before the transaction, which must not hold its locks while it
  // waits on the chain; a koperasi without a pool is answered inside it.
  const [known] = await db
    .select({ poolAddress: koperasi.poolAddress })
    .from(koperasi)
    .where(eq(koperasi.id, application.koperasiId));
  if (known?.poolAddress) {
    await assertNotPaused(client, getAddress(known.poolAddress));
  }
  return db.transaction(async (tx) => {
    if ((await kycStatus(tx, borrowerId)) !== "verified") {
      throw new ApiError(409, "EKYC_REQUIRED");
    }
    // Held with a shared lock until commit, so the consents the commitment
    // covers cannot be revoked in between.
    await requireAllConsents(tx, borrowerId);
    const [pool] = await tx
      .select({ poolAddress: koperasi.poolAddress })
      .from(koperasi)
      .where(eq(koperasi.id, application.koperasiId));
    if (!pool?.poolAddress) throw new ApiError(409, "POOL_NOT_READY");
    const [row] = await tx
      .insert(applications)
      .values({
        borrowerId,
        koperasiId: application.koperasiId,
        applicationRef: newRef(),
        amount: application.amount,
        tenorWeeks: application.tenorWeeks,
        purpose: application.purpose,
        applicationDate: utcDate(nowMs),
        status: "submitted",
      })
      .returning({
        id: applications.id,
        applicationRef: applications.applicationRef,
        status: applications.status,
        applicationDate: applications.applicationDate,
      });
    if (!row) throw new Error("application insert returned no row");
    const applicationCommitment = await commit(
      tx,
      config,
      row.id,
      "application",
      applicationPreimage({ id: row.id, ...application }),
    );
    const consentCommitment = await commit(
      tx,
      config,
      row.id,
      "consent",
      await consentPreimage(tx, borrowerId),
    );
    await enqueue(tx, {
      kind: "submit",
      idempotencyKey: `submit:${row.id}`,
      sender: "relayer",
      address: getAddress(pool.poolAddress),
      abi: "koperasiPool",
      functionName: "submit",
      args: [
        loanIdOf(row.applicationRef),
        applicationCommitment,
        consentCommitment,
      ],
      applicationId: row.id,
      koperasiId: application.koperasiId,
    });
    await audit(tx, {
      actorUserId: userId,
      action: "application.submitted",
      objectType: "application",
      objectId: row.id,
      // No amount: it is not needed to find the record.
      meta: { applicationId: row.id, koperasiId: application.koperasiId },
    });
    return row;
  });
}

/** The applications of one koperasi, newest first. */
export function listForKoperasi(db: Db, koperasiId: string) {
  return db
    .select(applicationColumns)
    .from(applications)
    .where(eq(applications.koperasiId, koperasiId))
    .orderBy(desc(applications.createdAt), desc(applications.id))
    .limit(LIST_LIMIT);
}

/** The applications of one user, as a borrower, newest first. */
export function listForUser(db: Db, userId: string) {
  return db
    .select(applicationColumns)
    .from(applications)
    .innerJoin(borrowers, eq(borrowers.id, applications.borrowerId))
    .where(eq(borrowers.userId, userId))
    .orderBy(desc(applications.createdAt), desc(applications.id))
    .limit(LIST_LIMIT);
}

/**
 * Runs when a `submit` job is confirmed. The pool's own `LoanSubmitted` event
 * must name this application's loan id; the status stays `submitted`, which it
 * already is: only the audit row records that the chain has the loan.
 */
export const submitConfirmed: JobHandler = async (tx, job, receipt) => {
  if (!job.applicationId) throw new Error("submit job has no application");
  const [application] = await tx
    .select({ applicationRef: applications.applicationRef })
    .from(applications)
    .where(eq(applications.id, job.applicationId));
  if (!application) throw new Error("submit job names an unknown application");
  const loanId = loanIdOf(application.applicationRef);
  const pool = getAddress(job.toAddress);
  // Another contract can log any event: only the pool's own counts.
  const submitted = receipt.logs.find(
    (log) =>
      log.address === pool &&
      log.eventName === "LoanSubmitted" &&
      typeof log.args === "object" &&
      log.args !== null &&
      !Array.isArray(log.args) &&
      typeof log.args.loanId === "string" &&
      log.args.loanId.toLowerCase() === loanId,
  );
  if (!submitted) throw new Error("no matching LoanSubmitted event");
  await audit(tx, {
    actorUserId: null,
    action: "application.onchain_submitted",
    objectType: "application",
    objectId: job.applicationId,
    meta: { applicationId: job.applicationId, jobId: job.id },
  });
};
