import { sql } from "drizzle-orm";
import type { Db, DbTransaction } from "./client";
import { rowsOf } from "./rows";

const ICS_ROLE = "lokartha_ics";

/** The callback left the `lokartha_ics` role; the transaction was rolled back. */
export class IcsRoleEscapeError extends Error {
  constructor() {
    super("transaction left the lokartha_ics role");
    this.name = "IcsRoleEscapeError";
  }
}

async function assertIcsRole(tx: DbTransaction): Promise<void> {
  const result = await tx.execute(sql`select current_user as role`);
  if (rowsOf<{ role: string }>(result)[0]?.role !== ICS_ROLE) {
    throw new IcsRoleEscapeError();
  }
}

/**
 * Run `fn` in a transaction whose role is `lokartha_ics`. That role can only
 * read `ics_inputs` and read/insert `credit_scores`, so scoring code cannot
 * see credit-bureau data. `SET LOCAL` reverts the role when the transaction
 * ends, so the pooled connection is never left switched.
 *
 * The role is checked again after `fn`; if the callback switched away
 * (`RESET ROLE`, `SET ROLE`, `set_config('role', ...)`) this throws
 * `IcsRoleEscapeError` and the transaction rolls back, discarding the result.
 * This is a tripwire, not a sandbox: callers must never hand `tx` or raw SQL
 * to untrusted code. Wrap it in a narrow store (the IcsStore) that exposes
 * only the fixed ics_inputs and credit_scores queries.
 */
export function withIcsRole<T>(
  db: Db,
  fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE lokartha_ics`);
    await assertIcsRole(tx);
    const result = await fn(tx);
    await assertIcsRole(tx);
    return result;
  });
}
