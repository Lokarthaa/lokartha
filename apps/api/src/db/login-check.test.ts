import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDb, testDb } from "../test/db";
import { checkDbLogin, type LoginRow, loginProblems } from "./login-check";

let t: TestDb;
beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});

/** A login row for a plain non-superuser that cannot touch `audit_log`. */
const PLAIN: LoginRow = {
  superuser: false,
  session_superuser: false,
  bypassrls: false,
  session_bypassrls: false,
  audit_update: false,
};

describe("loginProblems", () => {
  it("accepts a plain non-superuser login", () => {
    expect(loginProblems(PLAIN)).toEqual([]);
  });

  it("reports a distinct reason per failure", () => {
    expect(loginProblems({ ...PLAIN, superuser: true })).toEqual(["SUPERUSER"]);
    expect(loginProblems({ ...PLAIN, session_superuser: true })).toEqual([
      "SESSION_SUPERUSER",
    ]);
    expect(loginProblems({ ...PLAIN, bypassrls: true })).toEqual(["BYPASSRLS"]);
    expect(loginProblems({ ...PLAIN, session_bypassrls: true })).toEqual([
      "SESSION_BYPASSRLS",
    ]);
    expect(loginProblems({ ...PLAIN, audit_update: true })).toEqual([
      "AUDIT_LOG_UPDATE",
    ]);
  });
});

describe("checkDbLogin", () => {
  it("flags a superuser login that switched to a plain role", async () => {
    // The harness connection is a superuser session that ran `SET ROLE
    // app_login`; it could `RESET ROLE` back to superuser.
    expect(await checkDbLogin(t.db)).toEqual([
      "SESSION_SUPERUSER",
      "SESSION_BYPASSRLS",
    ]);
  });

  it("flags a superuser, which can also update audit_log", async () => {
    expect(await checkDbLogin(t.admin)).toEqual([
      "SUPERUSER",
      "SESSION_SUPERUSER",
      "BYPASSRLS",
      "SESSION_BYPASSRLS",
      "AUDIT_LOG_UPDATE",
    ]);
  });

  it("flags a role that bypasses row-level security", async () => {
    await t.admin.execute(sql`create role rls_bypasser nologin bypassrls`);
    const problems = await t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local role rls_bypasser`);
      return checkDbLogin(tx);
    });
    expect(problems).toContain("BYPASSRLS");
    expect(problems).not.toContain("SUPERUSER");
  });

  it("flags a role holding UPDATE on audit_log", async () => {
    await t.admin.execute(sql`create role audit_editor nologin`);
    await t.admin.execute(sql`grant update on audit_log to audit_editor`);
    const problems = await t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local role audit_editor`);
      return checkDbLogin(tx);
    });
    expect(problems).toContain("AUDIT_LOG_UPDATE");
    expect(problems).not.toContain("SUPERUSER");
  });
});
