/**
 * Shows, without changing anything, what the SALDO_ONCHAIN cutover will mint:
 * each account's saldo at SALDO_ONCHAIN_SINCE that has no cutover mint yet,
 * and how many accounts with saldo still have no saldo wallet (they get
 * theirs when they next sign in). The relayer queues the mints itself.
 *
 * Usage:
 *   bun run saldo:cutover -- --since 2026-12-10T03:00:00+07:00
 * (or SALDO_ONCHAIN_SINCE in .env.local). Needs DATABASE_URL.
 */
import { and, isNull, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Db } from "../db/client";
import { users, walletEntries } from "../db/schema";
import { cutoverBalances } from "../services/saldo-cutover";

const index = process.argv.indexOf("--since");
const raw =
  index === -1 ? process.env.SALDO_ONCHAIN_SINCE : process.argv[index + 1];
const since = raw ? new Date(raw) : null;
if (!since || Number.isNaN(since.getTime())) {
  console.error("Give --since <ISO time> or set SALDO_ONCHAIN_SINCE.");
  process.exit(1);
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("Missing DATABASE_URL (put it in .env.local).");
  process.exit(1);
}

const client = postgres(databaseUrl, { max: 1 });
const db = drizzle(client) as unknown as Db;
try {
  const due = await cutoverBalances(db, since, 100_000);
  const total = due.reduce((sum, row) => sum + row.amount, 0);
  const amount = sql<string>`sum(${walletEntries.amount})`;
  const unbound = await db
    .select({ amount })
    .from(walletEntries)
    .innerJoin(users, sql`${users.id} = ${walletEntries.userId}`)
    .where(and(lt(walletEntries.createdAt, since), isNull(users.saldoAddress)))
    .groupBy(users.id)
    .having(sql`${amount} > 0`);
  const rupiah = (n: number) => `Rp${n.toLocaleString("id-ID")}`;
  for (const row of due) {
    console.log(`${row.userId}  ${row.saldoAddress}  ${rupiah(row.amount)}`);
  }
  console.log(
    `\n${due.length} accounts, ${rupiah(total)} to mint at ${since.toISOString()}.`,
  );
  console.log(
    `${unbound.length} accounts with saldo have no saldo wallet yet ` +
      `(${rupiah(unbound.reduce((sum, row) => sum + Number(row.amount), 0))}).`,
  );
} finally {
  await client.end();
}
