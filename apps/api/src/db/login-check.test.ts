import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDb, testDb } from "../test/db";
import { checkDbLogin } from "./login-check";

let t: TestDb;
beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});

describe("checkDbLogin", () => {
  it("accepts a member of lokartha_app that is not a superuser", async () => {
    expect(await checkDbLogin(t.db)).toEqual([]);
  });

  it("flags a superuser, which can also update audit_log", async () => {
    expect(await checkDbLogin(t.admin)).toEqual([
      "SUPERUSER",
      "AUDIT_LOG_UPDATE",
    ]);
  });

  it("flags a role holding UPDATE on audit_log", async () => {
    await t.admin.execute(sql`create role audit_editor nologin`);
    await t.admin.execute(sql`grant update on audit_log to audit_editor`);
    const problems = await t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local role audit_editor`);
      return checkDbLogin(tx);
    });
    expect(problems).toEqual(["AUDIT_LOG_UPDATE"]);
  });
});
