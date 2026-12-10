import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const FOLDER = new URL("../../../../supabase/migrations/", import.meta.url);
/** The migration that moves the pool, applications and loans from weeks to months. */
const MONTHS = "20261210014522_large_sheva_callister";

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

const BORROWER_ID = "00000000-0000-0000-0000-0000000000b1";
const KOPERASI_ID = "00000000-0000-0000-0000-0000000000a1";

/** An application as the weekly schema stored it, with its loan on request. */
interface Legacy {
  ref: string;
  segment: "micro" | "small";
  weeks: number;
  days: number | null;
  loan?: { status: string; repayment: "weekly" | "bullet"; days: number };
}

const LEGACY: Legacy[] = [
  // The smallest and the largest weekly term, with and without days.
  { ref: "legacy-02w", segment: "micro", weeks: 2, days: null },
  { ref: "legacy-04w", segment: "micro", weeks: 4, days: 28 },
  { ref: "legacy-12w", segment: "micro", weeks: 12, days: 84 },
  { ref: "legacy-26w", segment: "micro", weeks: 26, days: null },
  { ref: "legacy-26d", segment: "micro", weeks: 13, days: 90 },
  // A small application keeps its invoice days; its months are a floor of 3.
  { ref: "legacy-inv", segment: "small", weeks: 9, days: 60 },
  // Loans: one with no schedule yet, one running, one bullet.
  {
    ref: "legacy-new",
    segment: "micro",
    weeks: 8,
    days: null,
    loan: { status: "awaiting_funding", repayment: "weekly", days: 56 },
  },
  {
    ref: "legacy-run",
    segment: "micro",
    weeks: 4,
    days: 28,
    loan: { status: "active", repayment: "weekly", days: 28 },
  },
  {
    ref: "legacy-bul",
    segment: "small",
    weeks: 9,
    days: 60,
    loan: { status: "under_review", repayment: "bullet", days: 60 },
  },
];

async function seedLegacy(client: PGlite): Promise<void> {
  await client.exec(`
    insert into users (id, privy_did) values ('00000000-0000-0000-0000-0000000000f1', 'did:privy:legacy');
    insert into koperasi (id, name, slug) values ('${KOPERASI_ID}', 'Legacy', 'legacy');
    insert into borrowers (id, user_id, koperasi_id, applicant_ref)
      values ('${BORROWER_ID}', '00000000-0000-0000-0000-0000000000f1', '${KOPERASI_ID}', 'applicant-legacy');
  `);
  let n = 0;
  for (const row of LEGACY) {
    n += 1;
    const application = `00000000-0000-0000-0000-0000000001${String(n).padStart(2, "0")}`;
    await client.exec(`
      insert into applications (id, borrower_id, koperasi_id, application_ref, amount, tenor_weeks,
        segment, tenor_days, purpose, application_date, status)
      values ('${application}', '${BORROWER_ID}', '${KOPERASI_ID}', '${row.ref}', 3000000, ${row.weeks},
        '${row.segment}', ${row.days ?? "null"}, 'stok', '2026-11-01', 'submitted');
    `);
    if (!row.loan) continue;
    await client.exec(`
      insert into loans (application_id, koperasi_id, borrower_id, segment, status, grade, decision_mode,
        requested, credit_line, principal, apr_bps, tenor_days, repayment, junior_bps, junior_amount,
        senior_amount, senior_rate_bps, senior_owed)
      values ('${application}', '${KOPERASI_ID}', '${BORROWER_ID}', '${row.segment}', '${row.loan.status}',
        'B', 'pending', 3000000, 3000000, 3000000, 1050, ${row.loan.days}, '${row.loan.repayment}',
        2000, 600000, 2400000, 700, 2410000);
    `);
  }
}

describe("the migration from weeks to months", () => {
  it("converts weekly rows to valid monthly ones", async () => {
    const journal = JSON.parse(
      readFileSync(new URL("meta/_journal.json", FOLDER), "utf8"),
    ) as Journal;
    const tags = journal.entries.map((entry) => entry.tag);
    const before = tags.slice(0, tags.indexOf(MONTHS));
    expect(tags.indexOf(MONTHS)).toBeGreaterThan(0);

    const client = new PGlite();
    try {
      for (const tag of before) await apply(client, tag);
      await seedLegacy(client);
      // A mirrored pool loan of 12 weeks.
      await client.exec(`
        insert into pool_loans (loan_id, pool_address, governance_address, chain_loan_id, stage,
          term_weeks, total_due_units)
        select id, '0xpool', '0xgov', '0xchain', 'active', 12, '1' from loans where repayment = 'weekly'
          and status = 'active';
      `);

      await apply(client, MONTHS);

      const applications = await client.query<{
        application_ref: string;
        tenor_months: number;
        tenor_days: number | null;
      }>(
        "select application_ref, tenor_months, tenor_days from applications order by application_ref",
      );
      const byRef = Object.fromEntries(
        applications.rows.map((row) => [row.application_ref, row]),
      );
      // greatest(3, ceil(days / 30)): weeks * 7 when the row has no days.
      expect(byRef["legacy-02w"]).toMatchObject({
        tenor_months: 3,
        tenor_days: null,
      });
      expect(byRef["legacy-04w"]).toMatchObject({
        tenor_months: 3,
        tenor_days: 90,
      });
      expect(byRef["legacy-12w"]).toMatchObject({
        tenor_months: 3,
        tenor_days: 90,
      });
      expect(byRef["legacy-26w"]).toMatchObject({
        tenor_months: 7,
        tenor_days: null,
      });
      expect(byRef["legacy-26d"]).toMatchObject({
        tenor_months: 3,
        tenor_days: 90,
      });
      expect(byRef["legacy-inv"]).toMatchObject({
        tenor_months: 3,
        tenor_days: 60,
      });
      expect(byRef["legacy-new"]).toMatchObject({ tenor_months: 3 });
      for (const row of applications.rows) {
        expect(row.tenor_months).toBeGreaterThanOrEqual(3);
        expect(row.tenor_months).toBeLessThanOrEqual(36);
      }

      const loans = await client.query<{
        application_ref: string;
        status: string;
        repayment: string;
        tenor_days: number;
      }>(
        `select a.application_ref, l.status, l.repayment, l.tenor_days
           from loans l join applications a on a.id = l.application_id order by 1`,
      );
      const loan = Object.fromEntries(
        loans.rows.map((row) => [row.application_ref, row]),
      );
      // No schedule yet: repriced in whole months (56 days = 8 weeks = 2 months, floored to 3).
      expect(loan["legacy-new"]).toMatchObject({
        repayment: "monthly",
        tenor_days: 90,
      });
      // Already running: its days stay, only the label follows.
      expect(loan["legacy-run"]).toMatchObject({
        repayment: "monthly",
        tenor_days: 28,
      });
      // Bullet loans are untouched.
      expect(loan["legacy-bul"]).toMatchObject({
        repayment: "bullet",
        tenor_days: 60,
      });

      const pool = await client.query<{ term_months: number }>(
        "select term_months from pool_loans",
      );
      // 12 weeks = 84 days = 3 months.
      expect(pool.rows).toEqual([{ term_months: 3 }]);

      // The new checks hold for every converted row.
      await expect(
        client.exec("update applications set tenor_months = 2"),
      ).rejects.toThrow(/applications_tenor_months_check/);
      await expect(
        client.exec("update applications set tenor_months = 37"),
      ).rejects.toThrow(/applications_tenor_months_check/);
      await expect(
        client.exec("update applications set tenor_days = 1081"),
      ).rejects.toThrow(/applications_tenor_days_check/);
      await client.exec(
        "update applications set tenor_months = 36, tenor_days = 1080 where application_ref = 'legacy-26w'",
      );
    } finally {
      await client.close();
    }
  }, 120_000);
});
