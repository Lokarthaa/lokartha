import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { isUniqueViolation } from "../db/errors";
import { borrowers, koperasi, koperasiMembers } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { newRef } from "../refs";
import { audit } from "../services/audit";
import { sealLocation } from "../services/business-location";
import { GeoPointSchema } from "../services/geo";

const RequestMembership = z.object({
  koperasiId: z.uuid(),
  businessProfile: z
    .object({
      businessName: z.string().trim().min(1).max(120),
      businessType: z.string().trim().min(1).max(60),
      address: z.string().trim().min(1).max(300),
      lat: GeoPointSchema.shape.lat.optional(),
      lng: GeoPointSchema.shape.lng.optional(),
    })
    // A location is both coordinates or neither.
    .refine(
      (profile) => (profile.lat === undefined) === (profile.lng === undefined),
    ),
});

const MAX_LOCATION_CHANGES_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

export function membershipRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
}): Hono<AppEnv> {
  const { columnKey } = deps.config;
  const locationLimiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_LOCATION_CHANGES_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock: deps.clock,
  });
  return new Hono<AppEnv>()
    .post("/memberships", limitBody(), async (c) => {
      const { user, db } = c.var;
      const { koperasiId, businessProfile } = await parseBody(
        c,
        RequestMembership,
      );
      const { lat, lng } = businessProfile;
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
            businessLocationEnc:
              lat === undefined || lng === undefined
                ? null
                : sealLocation(columnKey, { lat, lng }),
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
    })
    .patch(
      "/memberships/:id/business-location",
      limitBody(),
      locationLimiter,
      async (c) => {
        const { user, db } = c.var;
        const id = z.uuid().safeParse(c.req.param("id"));
        if (!id.success) throw new NotFound();
        const point = await parseBody(c, GeoPointSchema);
        // Only the borrower the membership belongs to sets where the business is.
        const [membership] = await db
          .select({ koperasiId: koperasiMembers.koperasiId })
          .from(koperasiMembers)
          .where(
            and(
              eq(koperasiMembers.id, id.data),
              eq(koperasiMembers.userId, user.id),
              eq(koperasiMembers.role, "borrower"),
            ),
          );
        if (!membership) throw new NotFound();
        await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(borrowers)
            .set({ businessLocationEnc: sealLocation(columnKey, point) })
            .where(
              and(
                eq(borrowers.userId, user.id),
                eq(borrowers.koperasiId, membership.koperasiId),
              ),
            )
            .returning({ id: borrowers.id });
          if (!updated) throw new NotFound();
          // The coordinates stay out of the audit trail.
          await audit(tx, {
            actorUserId: user.id,
            action: "borrower.business_location_set",
            objectType: "membership",
            objectId: id.data,
            meta: { koperasiId: membership.koperasiId },
          });
        });
        return c.json({ id: id.data });
      },
    );
}
