import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APP_LOGIN, errorChain, type TestDb, testDb } from "../test/db";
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
    await t.admin
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c", meta: { k: 1 } });

    expect(
      await rejection(t.admin.execute(sql`update audit_log set action = 'x'`)),
    ).toMatch(/append-only/);
    expect(
      await rejection(t.admin.execute(sql`delete from audit_log`)),
    ).toMatch(/append-only/);

    const rows = await t.admin.select().from(auditLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.action).toBe("a");
  });

  it("still allows INSERT", async () => {
    await t.admin
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    expect(await t.admin.select().from(auditLog)).toHaveLength(1);
  });
});

describe("migrations", () => {
  it("applying them a second time is a no-op", async () => {
    const count = async (): Promise<number> => {
      const result = await t.admin.execute(
        sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
      );
      return rowsOf<{ n: number }>(result)[0]?.n ?? -1;
    };
    const before = await count();
    const journal = JSON.parse(
      readFileSync(
        new URL(
          "../../../../supabase/migrations/meta/_journal.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { entries: unknown[] };
    expect(before).toBe(journal.entries.length);
    await migrate(t.admin);
    expect(await count()).toBe(before);
  });
});

describe("audit_log index", () => {
  it("has an index on action and object_id", async () => {
    const result = await t.admin.execute(
      sql`select indexdef from pg_indexes where indexname = 'audit_log_action_object_idx'`,
    );
    expect(rowsOf<{ indexdef: string }>(result)[0]?.indexdef).toMatch(
      /\(action, object_id\)/,
    );
  });
});

describe("roles migration", () => {
  it("can be re-executed when the roles and trigger already exist", async () => {
    const file = new URL(
      "../../../../supabase/migrations/20261101010000_roles_grants_audit.sql",
      import.meta.url,
    );
    const statements = readFileSync(file, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    expect(statements.length).toBeGreaterThan(10);
    for (const statement of statements) {
      await t.admin.execute(sql.raw(statement));
    }
    await t.admin
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    expect(
      await rejection(t.admin.execute(sql`update audit_log set action = 'x'`)),
    ).toMatch(/append-only/);
  });
});

describe("function privileges", () => {
  it("does not let lokartha_ics execute functions created after migration", async () => {
    await t.admin.execute(
      sql`create function public.zz_probe() returns int language sql as 'select 1'`,
    );
    const result = await t.admin.execute(
      sql`select has_function_privilege('lokartha_ics', 'public.zz_probe()', 'execute') as allowed`,
    );
    expect(rowsOf<{ allowed: boolean }>(result)[0]?.allowed).toBe(false);
  });
});

describe("test harness", () => {
  it("runs app queries as a non-superuser login and fixtures as the superuser", async () => {
    const whoami = sql`select current_user as name, r.rolsuper as super
      from pg_roles r where r.rolname = current_user`;
    const [app] = rowsOf<{ name: string; super: boolean }>(
      await t.db.execute(whoami),
    );
    const [superuser] = rowsOf<{ name: string; super: boolean }>(
      await t.admin.execute(whoami),
    );
    expect(app).toEqual({ name: APP_LOGIN, super: false });
    expect(superuser?.super).toBe(true);
    // The app handle is unchanged after a superuser statement.
    const again = rowsOf<{ name: string }>(
      await t.db.execute(sql`select current_user as name`),
    );
    expect(again[0]?.name).toBe(APP_LOGIN);
  });

  it("denies the app login what lokartha_app lacks", async () => {
    await t.admin
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    for (const statement of [
      "update audit_log set action = 'x'",
      "delete from audit_log",
      "truncate audit_log",
    ]) {
      expect(await rejection(t.db.execute(sql.raw(statement)))).toMatch(
        /permission denied/,
      );
    }
  });

  it("reset empties tables, including audit_log", async () => {
    await t.admin
      .insert(auditLog)
      .values({ action: "a", objectType: "b", objectId: "c" });
    await t.reset();
    expect(await t.admin.select().from(auditLog)).toHaveLength(0);
  });
});
