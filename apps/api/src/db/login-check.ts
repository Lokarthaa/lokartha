import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { rowsOf } from "./rows";

/** Why a database login may not run the API. */
export type LoginProblem = "SUPERUSER" | "AUDIT_LOG_UPDATE";

/**
 * Check the role the connection runs as. The API login must not be a
 * superuser (superusers bypass every grant) and must not be able to UPDATE
 * `audit_log` (the trigger still blocks it, but the grant is the first line).
 * Returns the problems found; empty means the login is safe.
 */
export async function checkDbLogin(db: Db): Promise<LoginProblem[]> {
  const result = await db.execute(sql`
    select
      (select rolsuper from pg_roles where rolname = current_user) as superuser,
      has_table_privilege(current_user, 'audit_log', 'UPDATE') as audit_update
  `);
  const [row] = rowsOf<{ superuser: boolean; audit_update: boolean }>(result);
  if (!row) throw new Error("login check returned no row");
  const problems: LoginProblem[] = [];
  if (row.superuser) problems.push("SUPERUSER");
  if (row.audit_update) problems.push("AUDIT_LOG_UPDATE");
  return problems;
}
