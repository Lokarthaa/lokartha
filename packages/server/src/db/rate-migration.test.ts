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
  /** Set once the request was scored. */
  claim?: boolean;
}

const LEGACY: Legacy[] = [
  // Not scored yet, so nothing was agreed: whole months and no rate.
  {
    n: 1,
    product: "cashflow",
    status: "verifying",
    aprBps: 1200,
    tenorDays: 28,
    installmentDays: 7,
  },
  {
    n: 2,
    product: "cashflow",
    status: "verifying",
    aprBps: 1200,
    tenorDays: 3650,
    installmentDays: 30,
  },
  // Scored and waiting for the borrower's yes: the offer is withdrawn.
  {
    n: 3,
    product: "cashflow",
    status: "verifying",
    aprBps: 900,
    tenorDays: 56,
    installmentDays: 7,
    claim: true,
  },
  // Accepted and listed, nobody put money in.
  {
    n: 4,
    product: "cashflow",
    status: "open",
    aprBps: 900,
    tenorDays: 84,
    installmentDays: 7,
    claim: true,
  },
  // Listed and part funded, on a 56 day weekly term.
  {
    n: 5,
    product: "cashflow",
    status: "open",
    aprBps: 1050,
    tenorDays: 56,
    installmentDays: 7,
    claim: true,
  },
  // Running: its schedule exists and stays, rate included.
  {
    n: 6,
    product: "cashflow",
    status: "active",
    aprBps: 900,
    tenorDays: 28,
    installmentDays: 7,
    claim: true,
  },
  {
    n: 7,
    product: "cashflow",
    status: "repaid",
    aprBps: 1200,
    tenorDays: 28,
    installmentDays: 7,
    claim: true,
  },
  // An invoice is priced by its grade and untouched.
  {
    n: 8,
    product: "invoice",
    status: "open",
    aprBps: 1200,
    tenorDays: 45,
    installmentDays: 7,
    claim: true,
  },
];

describe("the migration to a rate the first lender sets", () => {
  it("does not reprice what was agreed: it closes the request instead", async () => {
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
            principal, apr_bps, tenor_days, installment_days, status, income_claim_id, listed_at)
          values ('${loan(row.n)}', '${user(row.n)}', '${row.product}', 'Warung', 'Stok', 5000000,
            5000000, ${row.aprBps}, ${row.tenorDays}, ${row.installmentDays}, '${row.status}',
            ${row.claim ? `'claim-${row.n}'` : "null"},
            ${row.status === "open" ? "now() - interval '1 day'" : "null"});
        `);
      }
      await client.exec(`
        insert into users (id, privy_did) values ('${user(20)}', 'did:privy:rate-lender');
        insert into direct_contributions (loan_id, lender_user_id, amount)
          values ('${loan(5)}', '${user(20)}', 1000000);
        insert into direct_wallet_reservations (loan_id, lender_user_id, amount, expires_at)
          values ('${loan(4)}', '${user(20)}', 1000000, now() + interval '10 minutes');
      `);

      await apply(client, RATE);

      const rows = await client.query<{
        n: number;
        status: string;
        apr_bps: number | null;
        tenor_days: number;
        installment_days: number;
        closed: boolean;
        old_listing: boolean | null;
      }>(
        `select right(id::text, 2)::int as n, status, apr_bps, tenor_days, installment_days,
                closed_at is not null as closed,
                listed_at < now() - interval '7 days' as old_listing
           from direct_loans order by 1`,
      );
      const byLoan = Object.fromEntries(rows.rows.map((row) => [row.n, row]));
      // Nothing agreed yet: whole months (3650 days is 122 months, capped at 36), no rate.
      expect(byLoan[1]).toMatchObject({
        status: "verifying",
        apr_bps: null,
        tenor_days: 90,
        installment_days: 30,
      });
      expect(byLoan[2]).toMatchObject({
        status: "verifying",
        apr_bps: null,
        tenor_days: 1080,
        installment_days: 30,
      });
      // An offer nobody answered is withdrawn, its terms as they were.
      expect(byLoan[3]).toMatchObject({
        status: "cancelled",
        apr_bps: 900,
        tenor_days: 56,
        installment_days: 7,
        closed: true,
      });
      // Listed requests keep their terms and rate but their funding window is over,
      // so the expiry that already exists refunds and closes them.
      for (const n of [4, 5]) {
        expect(byLoan[n]).toMatchObject({
          status: "open",
          old_listing: true,
          installment_days: 7,
        });
      }
      expect(byLoan[4]).toMatchObject({ apr_bps: 900, tenor_days: 84 });
      expect(byLoan[5]).toMatchObject({ apr_bps: 1050, tenor_days: 56 });
      // Running and finished loans keep everything.
      expect(byLoan[6]).toMatchObject({
        status: "active",
        apr_bps: 900,
        tenor_days: 28,
        installment_days: 7,
        closed: false,
      });
      expect(byLoan[7]).toMatchObject({
        status: "repaid",
        apr_bps: 1200,
        tenor_days: 28,
      });
      // An invoice is untouched, its listing included.
      expect(byLoan[8]).toMatchObject({
        status: "open",
        apr_bps: 1200,
        tenor_days: 45,
        installment_days: 7,
        old_listing: false,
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
           values ('${loan(4)}', '${user(20)}', 1000000, 900, now() + interval '10 minutes')`,
      );
    } finally {
      await client.close();
    }
  }, 120_000);
});
