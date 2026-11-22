import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { migrate } from "./migrate";
import { migrationUrl } from "./migration-url";
import * as schema from "./schema";

// Read the url directly: migrating must not require the API secrets that
// loadConfig validates.
const target = migrationUrl(process.env);
if (!target) {
  console.error("DATABASE_URL_MIGRATE (or DATABASE_URL) is required");
  process.exit(1);
}
if (target.fellBack) {
  console.warn(
    "DATABASE_URL_MIGRATE is not set: migrating with DATABASE_URL. Use a separate owner login outside local development.",
  );
}
const client = postgres(target.url, { max: 1, onnotice: () => {} });
try {
  await migrate(drizzle(client, { schema }));
  console.log("migrations applied");
} finally {
  await client.end();
}
