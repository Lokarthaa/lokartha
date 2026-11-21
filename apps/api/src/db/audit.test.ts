import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorChain, rowsOf, type TestDb, testDb } from "../test/db";
import { migrate } from "./migrate";
import { auditLog } from "./schema";

let t: TestDb;

beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return errorChain(error);
  }
  throw new Error("expected the statement to be rejected");
}

describe("audit_log append-only trigger", () => {
  it("rejects UPDATE and DELETE even for the superuser", async () => {
    await t.db
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c", meta: { k: 1 } });

    expect(
      await rejection(t.db.execute(sql`update audit_log set action = 'x'`)),
    ).toMatch(/append-only/);
    expect(await rejection(t.db.execute(sql`delete from audit_log`))).toMatch(
      /append-only/,
    );

    const rows = await t.db.select().from(auditLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.action).toBe("a");
  });

  it("still allows INSERT", async () => {
    await t.db
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    expect(await t.db.select().from(auditLog)).toHaveLength(1);
  });
});

describe("migrations", () => {
  it("applying them a second time is a no-op", async () => {
    const count = async (): Promise<number> => {
      const result = await t.db.execute(
        sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
      );
      return rowsOf<{ n: number }>(result)[0]?.n ?? -1;
    };
    const before = await count();
    expect(before).toBe(2);
    await migrate(t.db);
    expect(await count()).toBe(before);
  });
});

describe("test harness", () => {
  it("reset empties tables, including audit_log", async () => {
    await t.db
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    await t.reset();
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});
