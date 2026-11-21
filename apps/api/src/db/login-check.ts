import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { rowsOf } from "./rows";

/** Why a database login may not run the API. */
export type LoginProblem =
  | "SUPERUSER"
  | "SESSION_SUPERUSER"
  | "BYPASSRLS"
  | "SESSION_BYPASSRLS"
  | "AUDIT_LOG_UPDATE";

/** What the login check reads about the connection. */
export interface LoginRow {
  /** `current_user` is a superuser. */
  superuser: boolean;
  /** `session_user` is a superuser (it can `RESET ROLE` back to it). */
  session_superuser: boolean;
  /** `current_user` bypasses row-level security. */
  bypassrls: boolean;
  /** `session_user` bypasses row-level security. */
  session_bypassrls: boolean;
  /** `current_user` holds UPDATE on `audit_log`. */
  audit_update: boolean;
}

/** The problems a login row shows, one distinct reason per failure. */
export function loginProblems(row: LoginRow): LoginProblem[] {
  const problems: LoginProblem[] = [];
  if (row.superuser) problems.push("SUPERUSER");
  if (row.session_superuser) problems.push("SESSION_SUPERUSER");
  if (row.bypassrls) problems.push("BYPASSRLS");
  if (row.session_bypassrls) problems.push("SESSION_BYPASSRLS");
  if (row.audit_update) problems.push("AUDIT_LOG_UPDATE");
  return problems;
}

/**
 * Check the role the connection runs as. Neither the role nor the session
 * user may be a superuser or bypass row-level security: a superuser login
 * that ran `SET ROLE` (for example `options=-c role=lokartha_app`) can
 * `RESET ROLE` back to superuser, and superusers bypass every grant. The
 * role must also not be able to UPDATE `audit_log` (the trigger still blocks
 * it, but the grant is the first line). Returns the problems found; empty
 * means the login is safe.
 */
export async function checkDbLogin(db: Db): Promise<LoginProblem[]> {
  const result = await db.execute(sql`
    select
      (select rolsuper from pg_roles where rolname = current_user) as superuser,
      (select rolsuper from pg_roles where rolname = session_user) as session_superuser,
      (select rolbypassrls from pg_roles where rolname = current_user) as bypassrls,
      (select rolbypassrls from pg_roles where rolname = session_user) as session_bypassrls,
      has_table_privilege(current_user, 'audit_log', 'UPDATE') as audit_update
  `);
  const [row] = rowsOf<LoginRow>(result);
  if (!row) throw new Error("login check returned no row");
  return loginProblems(row);
}
