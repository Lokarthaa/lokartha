import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  generatePersona,
  IcsResultSchema,
  RuleBasedExtractor,
  scoreIcs,
  seniorEntitlement,
  toIcsInput,
} from "@lokartha/shared";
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
  loan?: {
    status: string;
    repayment: "weekly" | "bullet";
    days: number;
    /** The Senior Pool's share, Rp; its entitlement is worked out from it. */
    senior?: number;
  };
}

const SENIOR_RATE_BPS = 700;
/** 1825 * 700 * 90 / 3_650_000 is 31.5: the tie that `Math.round` takes up. */
const TIE_SENIOR = 1_825;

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
    loan: {
      status: "awaiting_funding",
      repayment: "weekly",
      days: 56,
      senior: 2_400_000,
    },
  },
  // More loans with no schedule: another size, a tie, a long term and a loan under review.
  {
    ref: "legacy-new2",
    segment: "micro",
    weeks: 12,
    days: 84,
    loan: {
      status: "under_review",
      repayment: "weekly",
      days: 84,
      senior: 1_234_567,
    },
  },
  {
    ref: "legacy-tie",
    segment: "micro",
    weeks: 8,
    days: null,
    loan: {
      status: "awaiting_funding",
      repayment: "weekly",
      days: 56,
      senior: TIE_SENIOR,
    },
  },
  {
    ref: "legacy-long",
    segment: "micro",
    weeks: 26,
    days: 180,
    loan: {
      status: "awaiting_funding",
      repayment: "weekly",
      days: 180,
      senior: 9_999_900,
    },
  },
  {
    ref: "legacy-run",
    segment: "micro",
    weeks: 4,
    days: 28,
    loan: {
      status: "active",
      repayment: "weekly",
      days: 28,
      senior: 2_400_000,
    },
  },
  {
    ref: "legacy-bul",
    segment: "small",
    weeks: 9,
    days: 60,
    loan: {
      status: "under_review",
      repayment: "bullet",
      days: 60,
      senior: 2_400_000,
    },
  },
];

/** A score as ics-1.1.0 stored it: `termWeeks` and the weekly-era rates, here for a real persona. */
function legacyScore(kind: "granted" | "rejected", termWeeks: number) {
  const persona = generatePersona("warung_qris_lancar", 1);
  const features = new RuleBasedExtractor().extract({
    statement: persona.statement,
    ...(persona.qris ? { qris: persona.qris } : {}),
    ...(persona.payroll ? { payroll: persona.payroll } : {}),
    applicant: persona.applicant,
  });
  const { recommendedMonths: _months, ...current } = scoreIcs(
    toIcsInput(features),
  );
  const legacy = {
    ...current,
    termWeeks: kind === "rejected" ? 0 : termWeeks,
    aprBpsByGrade: { A: 1800, B: 2100, C: 2400 },
    rulesVersion: "ics-1.1.0",
    versions: { ...current.versions, rules: "ics-1.1.0" },
    ...(kind === "rejected"
      ? { grade: "D", recommendation: "reject", limit: 0 }
      : {}),
  };
  return legacy;
}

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
    const senior = row.loan.senior ?? 2_400_000;
    // Owed as it was worked out when the loan was made, on its weekly days.
    const owed = seniorEntitlement(senior, SENIOR_RATE_BPS, row.loan.days);
    await client.exec(`
      insert into loans (application_id, koperasi_id, borrower_id, segment, status, grade, decision_mode,
        requested, credit_line, principal, apr_bps, tenor_days, repayment, junior_bps, junior_amount,
        senior_amount, senior_rate_bps, senior_owed)
      values ('${application}', '${KOPERASI_ID}', '${BORROWER_ID}', '${row.segment}', '${row.loan.status}',
        'B', 'pending', 3000000, 3000000, 3000000, 1050, ${row.loan.days}, '${row.loan.repayment}',
        2000, 600000, ${senior}, ${SENIOR_RATE_BPS}, ${owed});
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
      // Scores stored before the change: a granted one and a rejected one.
      for (const [ref, kind, weeks] of [
        ["legacy-04w", "granted", 4],
        ["legacy-12w", "granted", 12],
        ["legacy-02w", "rejected", 2],
      ] as const) {
        await client.query(
          `insert into credit_scores (application_id, result, input_hash, rules_version, rules_hash)
             select id, $1::jsonb, 'input-hash', 'ics-1.1.0', 'rules-hash'
               from applications where application_ref = $2`,
          [JSON.stringify(legacyScore(kind, weeks)), ref],
        );
      }
      // A mirrored pool loan of 12 weeks.
      await client.exec(`
        insert into pool_loans (loan_id, pool_address, governance_address, chain_loan_id, stage,
          term_weeks, total_due_units)
        select id, '0xpool', '0xgov', '0xchain', 'active', 12, '1' from loans where repayment = 'weekly'
          and status = 'active';
      `);

      // Signature requests: one open, one done.
      await client.exec(`
        insert into pool_signature_requests (loan_id, kind, status, payload, deadline, created_by)
          select id, 'approve', 'collecting', '{"termWeeks": 4}', 1, '00000000-0000-0000-0000-0000000000f1'
            from loans where status = 'active';
        insert into pool_signature_requests (loan_id, kind, status, payload, deadline, created_by)
          select id, 'approve', 'done', '{"termWeeks": 4}', 1, '00000000-0000-0000-0000-0000000000f1'
            from loans where status = 'active';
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

      // The senior entitlement follows the new days, exactly as `seniorEntitlement` rounds it.
      const owed = await client.query<{
        application_ref: string;
        senior_amount: string;
        senior_owed: string;
        tenor_days: number;
      }>(
        `select a.application_ref, l.senior_amount, l.senior_owed, l.tenor_days
           from loans l join applications a on a.id = l.application_id order by 1`,
      );
      const owedOf = Object.fromEntries(
        owed.rows.map((row) => [row.application_ref, row]),
      );
      const unfunded = [
        "legacy-new",
        "legacy-new2",
        "legacy-tie",
        "legacy-long",
      ];
      const newDays = {
        "legacy-new": 90,
        "legacy-new2": 90,
        "legacy-tie": 90,
        "legacy-long": 180,
      };
      for (const ref of unfunded) {
        const row = owedOf[ref];
        const days = newDays[ref as keyof typeof newDays];
        expect(row?.tenor_days, ref).toBe(days);
        expect(Number(row?.senior_owed), ref).toBe(
          seniorEntitlement(Number(row?.senior_amount), SENIOR_RATE_BPS, days),
        );
      }
      // 1825 * 700 * 90 / 3_650_000 = 31.5, rounded up like Math.round.
      expect(Number(owedOf["legacy-tie"]?.senior_owed)).toBe(TIE_SENIOR + 32);
      // A running loan keeps the entitlement it was made with, on its weekly days.
      expect(Number(owedOf["legacy-run"]?.senior_owed)).toBe(
        seniorEntitlement(2_400_000, SENIOR_RATE_BPS, 28),
      );
      expect(Number(owedOf["legacy-bul"]?.senior_owed)).toBe(
        seniorEntitlement(2_400_000, SENIOR_RATE_BPS, 60),
      );

      // Stored scores parse with the current schema, in months and at the new rates.
      const scores = await client.query<{
        application_ref: string;
        result: unknown;
        rules_version: string;
      }>(
        `select a.application_ref, s.result, s.rules_version
           from credit_scores s join applications a on a.id = s.application_id order by 1`,
      );
      const scoreOf = Object.fromEntries(
        scores.rows.map((row) => [row.application_ref, row]),
      );
      const granted4 = IcsResultSchema.parse(scoreOf["legacy-04w"]?.result);
      expect(granted4.recommendedMonths).toBe(3); // 4 weeks = 28 days
      expect(granted4.aprBpsByGrade).toEqual({ A: 900, B: 1050, C: 1200 });
      expect(granted4.rulesVersion).toBe("ics-1.1.0");
      expect(scoreOf["legacy-04w"]?.rules_version).toBe("ics-1.1.0");
      expect(granted4).not.toHaveProperty("termWeeks");
      expect(
        IcsResultSchema.parse(scoreOf["legacy-12w"]?.result).recommendedMonths,
      ).toBe(3); // 12 weeks = 84 days
      const rejected = IcsResultSchema.parse(scoreOf["legacy-02w"]?.result);
      expect(rejected).toMatchObject({
        grade: "D",
        recommendedMonths: 0,
        limit: 0,
      });
      expect(rejected).not.toHaveProperty("termWeeks");

      // An open signature request is replaced; one already done stays.
      const requests = await client.query<{ status: string }>(
        "select status from pool_signature_requests order by status",
      );
      expect(requests.rows).toEqual([
        { status: "done" },
        { status: "replaced" },
      ]);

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
