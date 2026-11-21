import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { applications, borrowers } from "../db/schema";
import { ApiError } from "../errors";
import { newRef } from "../refs";
import { audit } from "./audit";
import { activeConsents } from "./consents";
import { kycStatus } from "./kyc";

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
 * both consents; the eKYC is reported first. The application and its audit
 * row are written together.
 */
export async function submitApplication(
  db: Db,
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
  const { userId, borrowerId, nowMs, application } = input;
  return db.transaction(async (tx) => {
    if ((await kycStatus(tx, borrowerId)) !== "verified") {
      throw new ApiError(409, "EKYC_REQUIRED");
    }
    const consented = await activeConsents(tx, borrowerId);
    if (
      !consented.has("cashflow_scoring") ||
      !consented.has("credit_history_review")
    ) {
      throw new ApiError(409, "CONSENT_REQUIRED");
    }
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
