import { sql } from "drizzle-orm";
import type { Db, DbTransaction } from "./client";

/**
 * Run `fn` in a transaction whose role is `lokartha_ics`. That role can only
 * read `ics_inputs` and read/insert `credit_scores`, so scoring code cannot
 * see credit-bureau data. `SET LOCAL` reverts the role when the transaction
 * ends, so the pooled connection is never left switched.
 */
export function withIcsRole<T>(
  db: Db,
  fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE lokartha_ics`);
    return fn(tx);
  });
}
