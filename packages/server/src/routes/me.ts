import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Clock } from "../clock";
import {
  ACCOUNT_ROLES,
  borrowers,
  koperasi,
  koperasiMembers,
  users,
} from "../db/schema";
import { limitBody, parseBody } from "../http";
import { Router } from "../router";
import { chooseRole } from "../services/account-role";

const RoleChoice = z.object({ role: z.enum(ACCOUNT_ROLES) }).strict();

export const meRoutes = ({ clock }: { clock: Clock }) =>
  new Router()
    .get("/me", limitBody(), async (c) => {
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
        .select({
          walletAddress: users.walletAddress,
          saldoAddress: users.saldoAddress,
          role: users.role,
        })
        .from(users)
        .where(eq(users.id, user.id));
      return c.json({
        id: user.id,
        isAdmin: user.isAdmin,
        walletAddress: row?.walletAddress ?? null,
        saldoAddress: row?.saldoAddress ?? null,
        role: row?.role ?? null,
        memberships,
      });
    })
    /** Picks the account's one side (borrower or lender). Set once; the other side is refused. */
    .post("/me/role", limitBody(), async (c) => {
      const { role } = await parseBody(c, RoleChoice);
      return c.json({
        role: await chooseRole(c.var.db, {
          userId: c.var.user.id,
          role,
          nowMs: clock.nowMs(),
        }),
      });
    });
