import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AppEnv } from "../auth/context";
import { koperasi, koperasiMembers } from "../db/schema";
import { limitBody } from "../http";

export const meRoutes = new Hono<AppEnv>().get(
  "/me",
  limitBody(),
  async (c) => {
    const { user, db } = c.var;
    const memberships = await db
      .select({
        id: koperasiMembers.id,
        koperasiId: koperasiMembers.koperasiId,
        koperasiSlug: koperasi.slug,
        role: koperasiMembers.role,
        status: koperasiMembers.status,
      })
      .from(koperasiMembers)
      .innerJoin(koperasi, eq(koperasi.id, koperasiMembers.koperasiId))
      .where(eq(koperasiMembers.userId, user.id));
    return c.json({ id: user.id, isAdmin: user.isAdmin, memberships });
  },
);
