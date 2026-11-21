import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { migrate } from "./migrate";
import * as schema from "./schema";

// Read DATABASE_URL directly: migrating must not require the API secrets that
// loadConfig validates.
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const client = postgres(url, { max: 1, onnotice: () => {} });
try {
  await migrate(drizzle(client, { schema }));
  console.log("migrations applied");
} finally {
  await client.end();
}
