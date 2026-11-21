import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { users } from "../db/schema";
import type { AppEnv, AuthUser } from "./context";
import type { AuthVerifier } from "./verifier";

const BEARER = /^Bearer (\S+)$/i;

/** Load the user for `privyDid`, creating it on first sight. */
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
  // Insert, or refresh the mirrored admin flag; concurrent first requests
  // converge on one row.
  const [row] = await db
    .insert(users)
    .values({ privyDid, isAdmin })
    .onConflictDoUpdate({ target: users.privyDid, set: { isAdmin } })
    .returning({ id: users.id });
  if (!row) throw new Error("user upsert returned no row");
  return { id: row.id, privyDid, isAdmin };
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
