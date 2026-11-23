import { eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { type Hex, isHex, type PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { isUniqueViolation } from "../db/errors";
import { koperasi, koperasiMembers, users } from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { audit } from "../services/audit";
import {
  confirmPoolTransaction,
  preparePoolTransaction,
} from "../services/pool-provisioning";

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

const ConfirmPool = z.object({
  txHash: z
    .string()
    .refine((value) => isHex(value, { strict: true }) && value.length === 66),
});

const Uuid = z.uuid();

/** The koperasi named in the path, for an admin only: everyone else, and a missing koperasi, get 404. */
export async function adminTarget(
  vars: AppEnv["Variables"],
  id: string,
): Promise<typeof koperasi.$inferSelect> {
  if (!vars.user.isAdmin || !Uuid.safeParse(id).success) throw new NotFound();
  const [row] = await vars.db
    .select()
    .from(koperasi)
    .where(eq(koperasi.id, id));
  if (!row) throw new NotFound();
  return row;
}

const POOL_CONFIRMATIONS_PER_MINUTE = 30;
const MINUTE_MS = 60_000;

export interface KoperasiRouteDeps {
  config: ApiConfig;
  clock: Clock;
  /** Reads the admin's `createPool` transaction back from the chain. */
  client: PublicClient;
}

export const koperasiRoutes = ({
  config,
  clock,
  client,
}: KoperasiRouteDeps): Hono<AppEnv> => {
  const poolLimiter = rateLimit({
    key: (c) => c.var.user.id,
    max: POOL_CONFIRMATIONS_PER_MINUTE,
    windowMs: MINUTE_MS,
    clock,
  });
  return new Hono<AppEnv>()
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
        ...supervisors.map((userId) => ({
          userId,
          role: "koperasi_supervisor",
        })),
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
    })
    .get("/koperasi/:id/pool/transaction", limitBody(), async (c) => {
      const { user, db } = c.var;
      const target = await adminTarget(c.var, c.req.param("id"));
      if (target.poolAddress) throw new ApiError(409, "POOL_EXISTS");
      const prepared = await preparePoolTransaction(db, config, target);
      // The admin sends this from the factory's ADMIN key: leave a trace of who asked.
      await audit(db, {
        actorUserId: user.id,
        action: "pool.transaction_prepared",
        objectType: "koperasi",
        objectId: target.id,
      });
      return c.json(prepared);
    })
    .post("/koperasi/:id/pool", limitBody(), poolLimiter, async (c) => {
      const { user, db } = c.var;
      const target = await adminTarget(c.var, c.req.param("id"));
      const { txHash } = await parseBody(c, ConfirmPool);
      return c.json(
        await confirmPoolTransaction(
          { db, config, client },
          target,
          txHash as Hex,
          user.id,
        ),
      );
    });
};
