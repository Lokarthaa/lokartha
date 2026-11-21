import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorChain, type TestDb, testDb } from "../test/db";
import { migrate } from "./migrate";
import { rowsOf } from "./rows";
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
    expect(before).toBe(4);
    await migrate(t.db);
    expect(await count()).toBe(before);
  });
});

describe("roles migration", () => {
  it("can be re-executed when the roles and trigger already exist", async () => {
    const file = new URL(
      "../../drizzle/0001_roles_grants_audit.sql",
      import.meta.url,
    );
    const statements = readFileSync(file, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    expect(statements.length).toBeGreaterThan(10);
    for (const statement of statements) {
      await t.db.execute(sql.raw(statement));
    }
    await t.db
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    expect(
      await rejection(t.db.execute(sql`update audit_log set action = 'x'`)),
    ).toMatch(/append-only/);
  });
});

describe("function privileges", () => {
  it("does not let lokartha_ics execute functions created after migration", async () => {
    await t.db.execute(
      sql`create function public.zz_probe() returns int language sql as 'select 1'`,
    );
    const result = await t.db.execute(
      sql`select has_function_privilege('lokartha_ics', 'public.zz_probe()', 'execute') as allowed`,
    );
    expect(rowsOf<{ allowed: boolean }>(result)[0]?.allowed).toBe(false);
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
