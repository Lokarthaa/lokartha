import { inArray } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { isUniqueViolation } from "../db/errors";
import { koperasi, koperasiMembers, users } from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody } from "../http";
import { audit } from "../services/audit";

/** PoolGovernance allows at most 10 signers per role. */
const MAX_SIGNERS_PER_ROLE = 10;
const SignerIds = z.array(z.uuid()).min(1).max(MAX_SIGNERS_PER_ROLE);

const CreateKoperasi = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  signers: z.object({
    officerUserIds: SignerIds,
    managerUserIds: SignerIds,
    supervisorUserIds: SignerIds,
  }),
});

export const koperasiRoutes = new Hono<AppEnv>()
  .get("/koperasi", limitBody(), async (c) => {
    const rows = await c.var.db
      .select({ id: koperasi.id, name: koperasi.name, slug: koperasi.slug })
      .from(koperasi)
      .orderBy(koperasi.name);
    return c.json({ koperasi: rows });
  })
  .post("/koperasi", limitBody(), async (c) => {
    const { user, db } = c.var;
    if (!user.isAdmin) throw new NotFound();
    const body = await parseBody(c, CreateKoperasi);

    const officers = [...new Set(body.signers.officerUserIds)];
    const managers = [...new Set(body.signers.managerUserIds)];
    const supervisors = [...new Set(body.signers.supervisorUserIds)];
    // One user holds one signer role: PoolGovernance needs distinct signers.
    if (
      new Set([...officers, ...managers, ...supervisors]).size !==
      officers.length + managers.length + supervisors.length
    ) {
      throw new InvalidRequest();
    }
    const signers = [
      ...officers.map((userId) => ({ userId, role: "koperasi_officer" })),
      ...managers.map((userId) => ({ userId, role: "koperasi_manager" })),
      ...supervisors.map((userId) => ({ userId, role: "koperasi_supervisor" })),
    ];
    const userIds = [...new Set(signers.map((s) => s.userId))];
    const found = await db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, userIds));
    if (found.length !== userIds.length) throw new InvalidRequest();

    try {
      const created = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(koperasi)
          .values({ name: body.name, slug: body.slug })
          .returning({
            id: koperasi.id,
            name: koperasi.name,
            slug: koperasi.slug,
          });
        if (!row) throw new Error("koperasi insert returned no row");
        await tx.insert(koperasiMembers).values(
          signers.map((s) => ({
            userId: s.userId,
            koperasiId: row.id,
            role: s.role,
            status: "active",
          })),
        );
        await audit(tx, {
          actorUserId: user.id,
          action: "koperasi.created",
          objectType: "koperasi",
          objectId: row.id,
          meta: {
            officerUserIds: officers,
            managerUserIds: managers,
            supervisorUserIds: supervisors,
          },
        });
        return row;
      });
      return c.json(created, 201);
    } catch (error) {
      // The slug is the only unique column a caller controls.
      if (isUniqueViolation(error)) throw new ApiError(409, "SLUG_TAKEN");
      throw error;
    }
  });
