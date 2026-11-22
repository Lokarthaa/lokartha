import { defineConfig } from "drizzle-kit";

// Migrations live in the repository's supabase/migrations, named the way the
// Supabase CLI expects. drizzle-kit generates them; tests and `db:migrate`
// apply them with Drizzle's migrator, production with `supabase db push`.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "../../supabase/migrations",
  migrations: { prefix: "supabase" },
});
