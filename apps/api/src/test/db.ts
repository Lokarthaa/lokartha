import { randomBytes } from "node:crypto";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Db } from "../db/client";
import { migrate } from "../db/migrate";
import { rowsOf } from "../db/rows";
import * as schema from "../db/schema";

/**
 * The login the app queries run as: a member of `lokartha_app` and
 * `lokartha_ics`, like a production API login whose `DATABASE_URL_ICS` is
 * empty. It is not a superuser, so a missing grant fails here as it would
 * there.
 */
export const APP_LOGIN = "app_login";

export interface TestDb {
  /** Runs as `app_login`: the grants and the audit_log guard apply. */
  db: Db;
  /** The connecting superuser, for migration, trigger and role tests and fixtures. */
  admin: Db;
  /**
   * A second connection pool on the same database, as `app_login`, like another
   * API process would have. Needs `TEST_DATABASE_URL`: PGlite has one connection.
   */
  pool(): Db;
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

async function truncateAll(admin: Db): Promise<void> {
  // TRUNCATE fires no row triggers, so audit_log's append-only trigger does
  // not block it; fiat_ledger's statement trigger does, so the superuser
  // harness reset runs as a replica (which fires no triggers) for this one
  // transaction. It is a harness-only operation.
  const db = admin;
  const result = await db.execute(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const tables = rowsOf<{ tablename: string }>(result).map(
    (r) => `"${r.tablename}"`,
  );
  if (tables.length === 0) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(
      sql.raw(`truncate table ${tables.join(", ")} restart identity cascade`),
    );
    // The migration seeds the single simulated-clock row; keep it present.
    await tx.execute(sql`insert into sim_clock (id, offset_ms) values (1, 0)`);
  });
}

/** Advisory lock key (in the server's maintenance database) for creating `APP_LOGIN`. */
const APP_LOGIN_LOCK = 727_001;

const CREATE_APP_LOGIN = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_LOGIN}') THEN
    CREATE ROLE ${APP_LOGIN} NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
GRANT lokartha_app, lokartha_ics TO ${APP_LOGIN};
`;

/**
 * PGlite has one connection, so the app handle and the superuser handle share
 * it. The connection runs as `app_login`; this wrapper lifts a single
 * transaction back to the session user (`SET LOCAL ROLE NONE` reverts at
 * commit), and the connection's transaction lock keeps app queries out of it.
 */
function asSessionUser(client: PGlite): PGlite {
  const lifted = <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    client.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE NONE");
      return run(tx);
    });
  return new Proxy(client, {
    get(target, property) {
      switch (property) {
        case "query":
          return (...args: Parameters<PGlite["query"]>) =>
            lifted((tx) => tx.query(...args));
        case "exec":
          return (...args: Parameters<PGlite["exec"]>) =>
            lifted((tx) => tx.exec(...args));
        case "transaction":
          return (callback: Parameters<PGlite["transaction"]>[0]) =>
            lifted((tx) => callback(tx));
        default: {
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      }
    },
  });
}

/** A fresh in-memory PGlite database, whatever `TEST_DATABASE_URL` says. */
export async function pgliteTestDb(): Promise<TestDb> {
  const client = new PGlite();
  await migrate(drizzlePglite(client, { schema }));
  await client.exec(CREATE_APP_LOGIN);
  await client.exec(`SET ROLE ${APP_LOGIN}`);
  const admin = drizzlePglite({ client: asSessionUser(client), schema });
  return {
    db: drizzlePglite(client, { schema }),
    admin,
    pool: () => {
      throw new Error("a second pool needs TEST_DATABASE_URL");
    },
    reset: () => truncateAll(admin),
    close: () => client.close(),
  };
}

async function postgresTestDb(serverUrl: string): Promise<TestDb> {
  const name = `lokartha_test_${randomBytes(6).toString("hex")}`;
  const server = postgres(serverUrl, { max: 1, onnotice: () => {} });
  await server.unsafe(`create database ${name}`);

  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const superClient = postgres(url.toString(), { max: 2, onnotice: () => {} });
  // Every connection of this pool starts as `app_login`.
  const appClient = postgres(url.toString(), {
    max: 4,
    onnotice: () => {},
    connection: { role: APP_LOGIN },
  });
  const admin = drizzlePostgres(superClient, { schema });
  const extraClients: postgres.Sql[] = [];
  async function close(): Promise<void> {
    await Promise.all(extraClients.map((client) => client.end()));
    await appClient.end();
    await superClient.end();
    await server.unsafe(`drop database ${name} with (force)`);
    await server.end();
  }
  try {
    await migrate(admin);
    // Roles belong to the cluster, not the database, and the lock lives in
    // the server's own database so parallel test files share it.
    await server.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${APP_LOGIN_LOCK})`;
      await tx.unsafe(CREATE_APP_LOGIN);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    db: drizzlePostgres(appClient, { schema }),
    admin,
    pool: () => {
      const client = postgres(url.toString(), {
        max: 4,
        onnotice: () => {},
        connection: { role: APP_LOGIN },
      });
      extraClients.push(client);
      return drizzlePostgres(client, { schema });
    },
    reset: () => truncateAll(admin),
    close,
  };
}

/**
 * A fresh, fully migrated database. Uses the Postgres server in
 * TEST_DATABASE_URL (one new database per call, dropped on close) when set,
 * otherwise an in-memory PGlite instance. `db` runs as the non-superuser
 * `app_login`; `admin` is the connecting superuser.
 */
export function testDb(): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  return url ? postgresTestDb(url) : pgliteTestDb();
}
