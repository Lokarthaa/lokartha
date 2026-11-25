import { defineConfig } from "drizzle-kit";

// `bun run db:generate` writes the SQL for a schema change into the
// repository's supabase/migrations. Run new files in the Supabase SQL editor,
// in order; tests apply the same files to an in-memory database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "../../supabase/migrations",
  migrations: { prefix: "supabase" },
});
