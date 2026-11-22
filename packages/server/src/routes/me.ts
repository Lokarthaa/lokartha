import { and, eq } from "drizzle-orm";
import { borrowers, koperasi, koperasiMembers, users } from "../db/schema";
import { limitBody } from "../http";
import { Router } from "../router";

export const meRoutes = new Router().get("/me", limitBody(), async (c) => {
  const { user, db } = c.var;
  // `applicantRef` is the borrower's own opaque reference, needed to bind the
  // source proofs they request; it is null for a non-borrower membership.
  const memberships = await db
    .select({
      id: koperasiMembers.id,
      koperasiId: koperasiMembers.koperasiId,
      koperasiSlug: koperasi.slug,
      role: koperasiMembers.role,
      status: koperasiMembers.status,
      applicantRef: borrowers.applicantRef,
    })
    .from(koperasiMembers)
    .innerJoin(koperasi, eq(koperasi.id, koperasiMembers.koperasiId))
    .leftJoin(
      borrowers,
      and(
        eq(borrowers.userId, koperasiMembers.userId),
        eq(borrowers.koperasiId, koperasiMembers.koperasiId),
      ),
    )
    .where(eq(koperasiMembers.userId, user.id));
  const [row] = await db
    .select({ walletAddress: users.walletAddress })
    .from(users)
    .where(eq(users.id, user.id));
  return c.json({
    id: user.id,
    isAdmin: user.isAdmin,
    walletAddress: row?.walletAddress ?? null,
    memberships,
  });
});
