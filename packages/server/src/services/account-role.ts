import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { type AccountRole, users } from "../db/schema";
import { ApiError } from "../errors";

/** The account's side, or null when it has not chosen one yet. */
export async function accountRole(
  db: Db,
  userId: string,
): Promise<AccountRole | null> {
  const [row] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, userId));
  return (row?.role as AccountRole | null | undefined) ?? null;
}

/**
 * Sets the account's side once. Choosing the side it already has is a no-op;
 * choosing the other side is refused with ROLE_TAKEN, so one account stays one role.
 */
export async function chooseRole(
  db: Db,
  input: { userId: string; role: AccountRole; nowMs: number },
): Promise<AccountRole> {
  await db
    .update(users)
    .set({ role: input.role, roleSetAt: new Date(input.nowMs) })
    .where(and(eq(users.id, input.userId), isNull(users.role)));
  const role = await accountRole(db, input.userId);
  if (role !== input.role) throw new ApiError(409, "ROLE_TAKEN");
  return role;
}

/**
 * Lets the call through only for an account on `role`. An account with no side yet takes
 * `role` now (its first borrow or fund decides it); one on the other side gets WRONG_ROLE.
 */
export async function requireRole(
  db: Db,
  input: { userId: string; role: AccountRole; nowMs: number },
): Promise<void> {
  const current = await accountRole(db, input.userId);
  if (current === input.role) return;
  if (current !== null) throw new ApiError(403, "WRONG_ROLE");
  try {
    await chooseRole(db, input);
  } catch {
    throw new ApiError(403, "WRONG_ROLE");
  }
}
