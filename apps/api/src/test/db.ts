import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Db } from "../db/client";
import { migrate } from "../db/migrate";
import * as schema from "../db/schema";

export interface TestDb {
  db: Db;
  /** Empty every table (the migration journal is kept). */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** The message of an error and of every `cause` below it. */
export function errorChain(error: unknown): string {
  const messages: string[] = [];
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  ) {
    messages.push(current.message);
  }
  return messages.join(" | ");
}

/**
 * Rows of a `db.execute` result. PGlite returns `{ rows }`, postgres.js an
 * array; the shared `Db` type cannot express either, hence `unknown`.
 */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows: T[] }).rows;
}

async function truncateAll(db: Db): Promise<void> {
  // TRUNCATE fires no row triggers, so audit_log's append-only trigger does
  // not block it; it is a harness-only operation run by the superuser.
  const result = await db.execute(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const tables = rowsOf<{ tablename: string }>(result).map(
    (r) => `"${r.tablename}"`,
  );
  if (tables.length === 0) return;
  await db.execute(
    sql.raw(`truncate table ${tables.join(", ")} restart identity cascade`),
  );
}

async function pgliteTestDb(): Promise<TestDb> {
  const client = new PGlite();
  const db = drizzlePglite(client, { schema });
  await migrate(db);
  return {
    db,
    reset: () => truncateAll(db),
    close: () => client.close(),
  };
}

async function postgresTestDb(serverUrl: string): Promise<TestDb> {
  const name = `lokartha_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(serverUrl, { max: 1 });
  await admin.unsafe(`create database ${name}`);

  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const client = postgres(url.toString(), { max: 4 });
  const db = drizzlePostgres(client, { schema });
  try {
    await migrate(db);
  } catch (error) {
    await client.end();
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.end();
    throw error;
  }
  return {
    db,
    reset: () => truncateAll(db),
    close: async () => {
      await client.end();
      await admin.unsafe(`drop database ${name} with (force)`);
      await admin.end();
    },
  };
}

/**
 * A fresh, fully migrated database. Uses the Postgres server in
 * TEST_DATABASE_URL (one new database per call, dropped on close) when set,
 * otherwise an in-memory PGlite instance. Tests run as the connecting
 * superuser; ICS tests switch role with `withIcsRole`.
 */
export function testDb(): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  return url ? postgresTestDb(url) : pgliteTestDb();
}
