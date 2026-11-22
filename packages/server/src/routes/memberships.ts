import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { requireKoperasiRole } from "../auth/guards";
import { isUniqueViolation } from "../db/errors";
import { borrowers, koperasi, koperasiMembers } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { limitBody, parseBody } from "../http";
import { newRef } from "../refs";
import { Router } from "../router";
import { audit } from "../services/audit";

const RequestMembership = z.object({
  koperasiId: z.uuid(),
  businessProfile: z.object({
    businessName: z.string().trim().min(1).max(120),
    businessType: z.string().trim().min(1).max(60),
    address: z.string().trim().min(1).max(300),
  }),
});

const LIST_LIMIT = 200;

export const membershipRoutes = new Router()
  /**
   * Borrower memberships of one koperasi with their business profile, for its
   * officers and managers: the manager needs the pending ones to approve them.
   */
  .get("/koperasi/:id/memberships", limitBody(), async (c) => {
    const koperasiId = c.req.param("id");
    await requireKoperasiRole(c, koperasiId, [
      "koperasi_officer",
      "koperasi_manager",
    ]);
    const rows = await c.var.db
      .select({
        id: koperasiMembers.id,
        userId: koperasiMembers.userId,
        status: koperasiMembers.status,
        createdAt: koperasiMembers.createdAt,
        businessName: borrowers.businessName,
        businessType: borrowers.businessType,
        address: borrowers.address,
      })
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
          eq(koperasiMembers.koperasiId, koperasiId),
          eq(koperasiMembers.role, "borrower"),
        ),
      )
      .orderBy(asc(koperasiMembers.createdAt))
      .limit(LIST_LIMIT);
    return c.json(
      rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    );
  })
  .post("/memberships", limitBody(), async (c) => {
    const { user, db } = c.var;
    const { koperasiId, businessProfile } = await parseBody(
      c,
      RequestMembership,
    );
    const [target] = await db
      .select({ id: koperasi.id })
      .from(koperasi)
      .where(eq(koperasi.id, koperasiId));
    if (!target) throw new NotFound();

    try {
      const membership = await db.transaction(async (tx) => {
        // The unique (user, koperasi, role) key rejects a second request.
        const [row] = await tx
          .insert(koperasiMembers)
          .values({
            userId: user.id,
            koperasiId,
            role: "borrower",
            status: "pending",
          })
          .returning({
            id: koperasiMembers.id,
            koperasiId: koperasiMembers.koperasiId,
            role: koperasiMembers.role,
            status: koperasiMembers.status,
          });
        if (!row) throw new Error("membership insert returned no row");
        await tx.insert(borrowers).values({
          userId: user.id,
          koperasiId,
          applicantRef: newRef(),
          businessName: businessProfile.businessName,
          businessType: businessProfile.businessType,
          address: businessProfile.address,
        });
        await audit(tx, {
          actorUserId: user.id,
          action: "membership.requested",
          objectType: "membership",
          objectId: row.id,
          meta: { koperasiId, role: row.role, status: row.status },
        });
        return row;
      });
      return c.json(membership, 201);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, "ALREADY_MEMBER");
      throw error;
    }
  })
  .post("/memberships/:id/approve", limitBody(), async (c) => {
    const { user, db } = c.var;
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new NotFound();
    const [target] = await db
      .select()
      .from(koperasiMembers)
      .where(eq(koperasiMembers.id, id.data));
    // Nobody approves their own membership; to the caller it does not exist.
    if (!target || target.userId === user.id) throw new NotFound();
    await requireKoperasiRole(c, target.koperasiId, ["koperasi_manager"]);

    const status = await db.transaction(async (tx) => {
      const [approved] = await tx
        .update(koperasiMembers)
        .set({ status: "active" })
        .where(
          and(
            eq(koperasiMembers.id, target.id),
            eq(koperasiMembers.status, "pending"),
          ),
        )
        .returning({ status: koperasiMembers.status });
      // Already active: nothing changed, so nothing is audited.
      if (!approved) return target.status;
      await audit(tx, {
        actorUserId: user.id,
        action: "membership.approved",
        objectType: "membership",
        objectId: target.id,
        meta: {
          koperasiId: target.koperasiId,
          role: target.role,
          status: approved.status,
        },
      });
      return approved.status;
    });
    return c.json({ id: target.id, status });
  });
