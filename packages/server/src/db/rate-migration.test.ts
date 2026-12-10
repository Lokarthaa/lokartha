import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const FOLDER = new URL("../../../../supabase/migrations/", import.meta.url);
/** The migration that lets a cash-flow loan have no rate until its first lender names one. */
const RATE = "20261210020425_keen_stryfe";

interface Journal {
  entries: { tag: string }[];
}

/** One migration file's statements, as the Drizzle migrator splits them. */
function statements(tag: string): string[] {
  return readFileSync(new URL(`${tag}.sql`, FOLDER), "utf8").split(
    "--> statement-breakpoint",
  );
}

async function apply(client: PGlite, tag: string): Promise<void> {
  for (const statement of statements(tag)) await client.exec(statement);
}

const user = (n: number) =>
  `00000000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const loan = (n: number) =>
  `00000000-0000-0000-0000-0000000001${String(n).padStart(2, "0")}`;

/** A direct loan as the weekly schema stored it. */
interface Legacy {
  n: number;
  product: "cashflow" | "invoice";
  status: string;
  aprBps: number;
  tenorDays: number;
  installmentDays: number;
}

const LEGACY: Legacy[] = [
  // Unscored and unfunded: weekly, with the placeholder rate.
  {
    n: 1,
    product: "cashflow",
    status: "verifying",
    aprBps: 1200,
    tenorDays: 28,
    installmentDays: 7,
  },
  // Listed, nobody has put money in.
  {
    n: 2,
    product: "cashflow",
    status: "open",
    aprBps: 900,
    tenorDays: 84,
    installmentDays: 7,
  },
  // Listed and part funded: its lenders agreed to the rate.
  {
    n: 3,
    product: "cashflow",
    status: "open",
    aprBps: 900,
    tenorDays: 120,
    installmentDays: 30,
  },
  // Running: its schedule exists and stays.
  {
    n: 4,
    product: "cashflow",
    status: "active",
    aprBps: 900,
    tenorDays: 28,
    installmentDays: 7,
  },
  // An invoice is priced by its grade.
  {
    n: 5,
    product: "invoice",
    status: "open",
    aprBps: 1200,
    tenorDays: 45,
    installmentDays: 7,
  },
  // Listed, its only share was given back.
  {
    n: 6,
    product: "cashflow",
    status: "open",
    aprBps: 1050,
    tenorDays: 60,
    installmentDays: 30,
  },
];

describe("the migration to a rate the first lender sets", () => {
  it("frees the rate of unfunded requests and leaves funded loans as they are", async () => {
    const journal = JSON.parse(
      readFileSync(new URL("meta/_journal.json", FOLDER), "utf8"),
    ) as Journal;
    const tags = journal.entries.map((entry) => entry.tag);
    expect(tags.indexOf(RATE)).toBeGreaterThan(0);

    const client = new PGlite();
    try {
      for (const tag of tags.slice(0, tags.indexOf(RATE))) {
        await apply(client, tag);
      }
      for (const row of LEGACY) {
        await client.exec(`
          insert into users (id, privy_did) values ('${user(row.n)}', 'did:privy:rate-${row.n}');
          insert into direct_loans (id, borrower_user_id, product, business_name, purpose, requested,
            principal, apr_bps, tenor_days, installment_days, status)
          values ('${loan(row.n)}', '${user(row.n)}', '${row.product}', 'Warung', 'Stok', 5000000,
            5000000, ${row.aprBps}, ${row.tenorDays}, ${row.installmentDays}, '${row.status}');
        `);
      }
      await client.exec(`
        insert into users (id, privy_did) values ('${user(20)}', 'did:privy:rate-lender');
        insert into direct_contributions (loan_id, lender_user_id, amount)
          values ('${loan(3)}', '${user(20)}', 1000000);
        insert into direct_contributions (loan_id, lender_user_id, amount, reversed_at)
          values ('${loan(6)}', '${user(20)}', 1000000, now());
        insert into direct_wallet_reservations (loan_id, lender_user_id, amount, expires_at)
          values ('${loan(2)}', '${user(20)}', 1000000, now() + interval '10 minutes');
      `);

      await apply(client, RATE);

      const rows = await client.query<{
        n: number;
        apr_bps: number | null;
        tenor_days: number;
        installment_days: number;
      }>(
        `select right(id::text, 2)::int as n, apr_bps, tenor_days, installment_days
           from direct_loans order by 1`,
      );
      const byLoan = Object.fromEntries(rows.rows.map((row) => [row.n, row]));
      // Whole months at 30 days, from 3 months up, and no rate yet.
      expect(byLoan[1]).toMatchObject({
        apr_bps: null,
        tenor_days: 90,
        installment_days: 30,
      });
      expect(byLoan[2]).toMatchObject({
        apr_bps: null,
        tenor_days: 90,
        installment_days: 30,
      });
      // Part funded: the rate its lenders agreed to stays.
      expect(byLoan[3]).toMatchObject({
        apr_bps: 900,
        tenor_days: 120,
        installment_days: 30,
      });
      // Running loans and invoices are untouched.
      expect(byLoan[4]).toMatchObject({
        apr_bps: 900,
        tenor_days: 28,
        installment_days: 7,
      });
      expect(byLoan[5]).toMatchObject({
        apr_bps: 1200,
        tenor_days: 45,
        installment_days: 7,
      });
      // A share given back counts for nothing.
      expect(byLoan[6]).toMatchObject({
        apr_bps: null,
        tenor_days: 90,
        installment_days: 30,
      });

      // A reservation held before is used up: it was for the book without rates.
      const held = await client.query<{
        consumed: boolean;
        apr_bps: number | null;
      }>(
        "select consumed_at is not null as consumed, apr_bps from direct_wallet_reservations",
      );
      expect(held.rows).toEqual([{ consumed: true, apr_bps: null }]);

      // The column takes a null now, and a reservation takes a rate.
      await client.exec(
        `insert into direct_wallet_reservations (loan_id, lender_user_id, amount, apr_bps, expires_at)
           values ('${loan(2)}', '${user(20)}', 1000000, 900, now() + interval '10 minutes')`,
      );
    } finally {
      await client.close();
    }
  }, 120_000);
});
