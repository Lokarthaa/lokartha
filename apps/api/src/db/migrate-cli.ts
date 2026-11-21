import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { migrate } from "./migrate";
import * as schema from "./schema";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const client = postgres(url, { max: 1 });
try {
  await migrate(drizzle(client, { schema }));
  console.log("migrations applied");
} finally {
  await client.end();
}
