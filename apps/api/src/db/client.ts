import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

/**
 * A Drizzle Postgres database. Both the postgres.js driver (production, CI)
 * and PGlite (local tests) produce a value assignable to this type.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/** The transaction handle passed to `Db.transaction` callbacks. */
export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Open a postgres.js connection pool for `url` and wrap it in Drizzle. */
export function createDb(url: string): Db {
  return drizzle(postgres(url), { schema });
}

export { schema };
