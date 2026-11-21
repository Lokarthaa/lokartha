import { and, eq, ne } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { users } from "../db/schema";
import { audit } from "../services/audit";
import type { AppEnv, AuthUser } from "./context";
import type { AuthVerifier } from "./verifier";

const BEARER = /^Bearer (\S+)$/i;

/**
 * Load the user for `privyDid`, creating it on first sight. The `is_admin`
 * column mirrors `ADMIN_PRIVY_DIDS`; each time the mirror changes (a new admin
 * included) one `user.admin_changed` audit row is written with the change.
 */
async function upsertUser(
  db: Db,
  privyDid: string,
  isAdmin: boolean,
): Promise<AuthUser> {
  const [existing] = await db
    .select({ id: users.id, isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.privyDid, privyDid));
  if (existing && existing.isAdmin === isAdmin) {
    return { id: existing.id, privyDid, isAdmin };
  }
  const id = await db.transaction(async (tx) => {
    const auditChange = (userId: string): Promise<void> =>
      audit(tx, {
        actorUserId: null,
        action: "user.admin_changed",
        objectType: "user",
        objectId: userId,
        meta: { userId, isAdmin },
      });
    // Concurrent first requests converge on one row: the loser of the insert
    // falls through to the update, and only a real change is audited.
    const [inserted] = await tx
      .insert(users)
      .values({ privyDid, isAdmin })
      .onConflictDoNothing({ target: users.privyDid })
      .returning({ id: users.id });
    if (inserted) {
      if (isAdmin) await auditChange(inserted.id);
      return inserted.id;
    }
    const [changed] = await tx
      .update(users)
      .set({ isAdmin })
      .where(and(eq(users.privyDid, privyDid), ne(users.isAdmin, isAdmin)))
      .returning({ id: users.id });
    if (changed) {
      await auditChange(changed.id);
      return changed.id;
    }
    const [row] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.privyDid, privyDid));
    if (!row) throw new Error("user upsert returned no row");
    return row.id;
  });
  return { id, privyDid, isAdmin };
}

/**
 * Requires `Authorization: Bearer <privy access token>`, then loads (or
 * creates) the user and exposes it as `c.var.user`.
 */
export function requireAuth(deps: { config: ApiConfig; auth: AuthVerifier }) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const token = BEARER.exec(c.req.header("Authorization") ?? "")?.[1];
    const identity = token ? await deps.auth.verify(token) : null;
    if (!identity) return c.json({ error: "UNAUTHENTICATED" }, 401);
    const isAdmin = deps.config.adminPrivyDids.includes(identity.privyDid);
    c.set("user", await upsertUser(c.var.db, identity.privyDid, isAdmin));
    await next();
  });
}
