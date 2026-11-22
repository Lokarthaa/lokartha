import { fileURLToPath } from "node:url";
import type { Db } from "./client";

const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("../../../../supabase/migrations", import.meta.url),
);

/**
 * Apply pending migrations from `supabase/migrations`. Safe to call repeatedly:
 * Drizzle's journal table makes already-applied migrations a no-op.
 */
export async function migrate(db: Db): Promise<void> {
  const config = { migrationsFolder: MIGRATIONS_FOLDER };
  // postgres.js exposes its client as a callable tag; PGlite as an object.
  const client = "$client" in db ? db.$client : undefined;
  if (typeof client === "function") {
    const { migrate: run } = await import("drizzle-orm/postgres-js/migrator");
    await run(db as Parameters<typeof run>[0], config);
    return;
  }
  const { migrate: run } = await import("drizzle-orm/pglite/migrator");
  await run(db as Parameters<typeof run>[0], config);
}
