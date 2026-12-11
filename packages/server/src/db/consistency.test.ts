import { getTableColumns } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorChain, type TestDb, testDb } from "../test/db";
import * as schema from "./schema";

/** Values the database derives must not also be stored, and copies must not drift. */
let t: TestDb;
beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

describe("no stored totals that a ledger already holds", () => {
  it.each([
    ["neobankAccounts", "balance"],
    ["loans", "seniorPaid"],
    ["loans", "juniorPaid"],
    ["seniorPositions", "deposited"],
    ["seniorPositions", "withdrawn"],
    ["sftTokens", "value"],
    ["sftTokens", "allocations"],
  ] as const)("%s has no %s column", (table, column) => {
    expect(Object.keys(getTableColumns(schema[table]))).not.toContain(column);
  });

  it("records a payment once, in loan_payments, not again as an event", () => {
    expect(schema.LOAN_EVENT_KINDS).not.toContain("payment");
  });
});

describe("a loan belongs to its application's koperasi and borrower", () => {
  async function seed() {
    const [user] = await t.admin
      .insert(schema.users)
      .values({ privyDid: "did:privy:warung" })
      .returning();
    const [a, b] = await t.admin
      .insert(schema.koperasi)
      .values([
        { name: "A", slug: "a" },
        { name: "B", slug: "b" },
      ])
      .returning();
    if (!user || !a || !b) throw new Error("seed failed");
    const [borrower] = await t.admin
      .insert(schema.borrowers)
      .values({
        userId: user.id,
        koperasiId: a.id,
        applicantRef: "applicant-1",
      })
      .returning();
    if (!borrower) throw new Error("seed failed");
    const [application] = await t.admin
      .insert(schema.applications)
      .values({
        borrowerId: borrower.id,
        koperasiId: a.id,
        applicationRef: "application-1",
        amount: 5_000_000,
        tenorMonths: 3,
        purpose: "stok",
        applicationDate: "2026-11-27",
      })
      .returning();
    if (!application) throw new Error("seed failed");
    const loan = (koperasiId: string, segment = "micro") =>
      t.admin.insert(schema.loans).values({
        applicationId: application.id,
        koperasiId,
        borrowerId: borrower.id,
        segment,
        status: "under_review",
        grade: "B",
        decisionMode: "pending",
        requested: 5_000_000,
        creditLine: 5_000_000,
        principal: 5_000_000,
        aprBps: 1_050,
        tenorDays: 90,
        repayment: "monthly",
        juniorBps: 2_000,
        juniorAmount: 1_000_000,
        seniorAmount: 4_000_000,
        seniorRateBps: 700,
        seniorOwed: 4_021_000,
      });
    return { a: a.id, b: b.id, loan };
  }

  it("accepts the matching copy", async () => {
    const { a, loan } = await seed();
    await loan(a);
    expect(await t.admin.select().from(schema.loans)).toHaveLength(1);
  });

  it("rejects another koperasi", async () => {
    const { b, loan } = await seed();
    expect(errorChain(await loan(b).catch((e: unknown) => e))).toMatch(
      /loans_application_fk/,
    );
  });

  it("rejects another segment", async () => {
    const { a, loan } = await seed();
    expect(errorChain(await loan(a, "small").catch((e: unknown) => e))).toMatch(
      /loans_application_fk/,
    );
  });
});
