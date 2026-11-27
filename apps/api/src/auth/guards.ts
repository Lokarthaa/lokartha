import { and, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import {
  applications,
  borrowers,
  type KOPERASI_ROLES,
  koperasiMembers,
} from "../db/schema";
import { InvalidRequest, NotFound } from "../errors";
import type { AppEnv } from "./context";

type Role = (typeof KOPERASI_ROLES)[number];
export type BorrowerRow = typeof borrowers.$inferSelect;
export type MembershipRow = typeof koperasiMembers.$inferSelect;
export type ApplicationRow = typeof applications.$inferSelect;

const Uuid = z.uuid();

/** The staff of a koperasi who may read its loans, collections and jobs. */
export const STAFF_ROLES = [
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
] as const satisfies readonly Role[];

/**
 * Per-object guards. Each returns the row the caller may act on, or throws
 * `NotFound`: a missing object, a malformed id and a forbidden object all look
 * the same, so a response never confirms that an object exists.
 */

/** The caller's active membership in `koperasiId` with one of `roles`. */
export async function requireKoperasiRole(
  c: Context<AppEnv>,
  koperasiId: string,
  roles: readonly Role[],
): Promise<MembershipRow> {
  if (!Uuid.safeParse(koperasiId).success) throw new NotFound();
  const [membership] = await c.var.db
    .select()
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.userId, c.var.user.id),
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(koperasiMembers.role, [...roles]),
      ),
    )
    .limit(1);
  if (!membership) throw new NotFound();
  return membership;
}

/**
 * The caller's borrower record in a koperasi where they are an active
 * borrower member. `koperasiId` picks one when the caller belongs to several;
 * without it, exactly one active membership must exist. No active borrower
 * membership at all is `NotFound`; an unresolved choice is `InvalidRequest`.
 */
export async function requireActiveBorrower(
  c: Context<AppEnv>,
  koperasiId?: string,
): Promise<BorrowerRow> {
  if (koperasiId !== undefined && !Uuid.safeParse(koperasiId).success) {
    throw new NotFound();
  }
  const rows = await c.var.db
    .select({ borrower: borrowers })
    .from(koperasiMembers)
    .innerJoin(
      borrowers,
      and(
        eq(borrowers.userId, koperasiMembers.userId),
        eq(borrowers.koperasiId, koperasiMembers.koperasiId),
      ),
    )
    .where(
      and(
        eq(koperasiMembers.userId, c.var.user.id),
        eq(koperasiMembers.role, "borrower"),
        eq(koperasiMembers.status, "active"),
        koperasiId === undefined
          ? undefined
          : eq(koperasiMembers.koperasiId, koperasiId),
      ),
    )
    .limit(2);
  const [first, second] = rows;
  if (!first) throw new NotFound();
  if (second) throw new InvalidRequest();
  return first.borrower;
}

async function findApplication(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  if (!Uuid.safeParse(applicationId).success) throw new NotFound();
  const [application] = await c.var.db
    .select()
    .from(applications)
    .where(eq(applications.id, applicationId));
  if (!application) throw new NotFound();
  return application;
}

/** The application, only when the caller is the borrower who owns it. */
export async function requireBorrowerOf(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  const application = await findApplication(c, applicationId);
  const [owner] = await c.var.db
    .select({ id: borrowers.id })
    .from(borrowers)
    .where(
      and(
        eq(borrowers.id, application.borrowerId),
        eq(borrowers.userId, c.var.user.id),
      ),
    );
  if (!owner) throw new NotFound();
  return application;
}

/** The application, only when the caller is an active member of its koperasi holding one of `roles`. */
export async function requireStaffOf(
  c: Context<AppEnv>,
  applicationId: string,
  roles: readonly Role[],
): Promise<ApplicationRow> {
  const application = await findApplication(c, applicationId);
  await requireKoperasiRole(c, application.koperasiId, roles);
  return application;
}

/** The application, only when the caller is an active officer of its koperasi. */
export function requireOfficerOf(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  return requireStaffOf(c, applicationId, ["koperasi_officer"]);
}

/**
 * The application, for an officer of its koperasi who is not its borrower:
 * an officer cannot act on their own application (404, like any other
 * authorization failure).
 */
export async function requireReviewerOf(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  return rejectApplicant(c, await requireOfficerOf(c, applicationId));
}

/**
 * Like `requireReviewerOf`, for the signers of an approve: an officer or a
 * manager of the koperasi, never the applicant.
 */
export async function requireApproverOf(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  return rejectApplicant(
    c,
    await requireStaffOf(c, applicationId, [
      "koperasi_officer",
      "koperasi_manager",
    ]),
  );
}

async function rejectApplicant(
  c: Context<AppEnv>,
  application: ApplicationRow,
): Promise<ApplicationRow> {
  const [borrower] = await c.var.db
    .select({ userId: borrowers.userId })
    .from(borrowers)
    .where(eq(borrowers.id, application.borrowerId));
  if (borrower?.userId === c.var.user.id) throw new NotFound();
  return application;
}
