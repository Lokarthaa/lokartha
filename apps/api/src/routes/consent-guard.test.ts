import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  borrowers,
  koperasiMembers,
  loanTerms,
  preparedApprovals,
  relayerJobs,
} from "../db/schema";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  createLoanFlow,
  json,
  type LoanFlow,
  within,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

/**
 * The consents a score rests on, and the borrower's membership, hold until
 * the money is paid out: a revocation after scoring stops every later step.
 */
describe.skipIf(skip)("consents and membership through disbursement", () => {
  let chain: TestChain;
  let flow: LoanFlow;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  beforeEach(async () => {
    await flow.t.reset();
  });

  async function revoke(applied: Applied, kind: string): Promise<void> {
    const list = await json<{ id: string; kind: string; revokedAt: null }[]>(
      await flow.t.call(applied.did, "GET", "/consents"),
    );
    const target = list.find((item) => item.kind === kind);
    if (!target) throw new Error("no such consent");
    const response = await flow.t.call(
      applied.did,
      "DELETE",
      `/consents/${target.id}`,
    );
    expect(response.status).toBe(200);
  }

  /** A funded pool, an application scored and reviewed. */
  async function reviewedApplication(
    slug: string,
  ): Promise<{ applied: Applied; principal: number }> {
    const setup = await flow.provision(slug);
    await flow.deposit(setup, 500_000_000, slug);
    const applied = await flow.apply(setup, slug);
    const limit = await flow.scored(applied);
    await flow.reviewed(applied);
    return { applied, principal: within(limit) };
  }

  it("refuses a decision once a consent was revoked", async () => {
    const { applied, principal } = await reviewedApplication("cg-decision");
    await revoke(applied, "cashflow_scoring");
    const response = await flow.t.call(
      applied.officerDid,
      "POST",
      flow.appPath(applied, "/decision"),
      { kind: "approve", principal, termWeeks: 8, reason: "Arus kas stabil" },
    );
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "CONSENT_REQUIRED" });
  });

  it("refuses the final Approve signature once a consent was revoked, and keeps the signature unused", async () => {
    const { applied, principal } = await reviewedApplication("cg-approve");
    const prepared = await flow.decide(applied, principal);
    await revoke(applied, "credit_history_review");
    const sent = await flow.signApprove(applied, prepared);
    expect(sent.status).toBe(409);
    expect(await json(sent)).toEqual({ error: "CONSENT_REQUIRED" });
    expect(
      await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.kind, "approve")),
    ).toHaveLength(0);
    const [row] = await flow.t.db
      .select()
      .from(preparedApprovals)
      .where(eq(preparedApprovals.action, "Approve"));
    expect(row?.usedAt).toBeNull();
    expect(await flow.dbStatus(applied)).toBe("under_review");
  });

  it("refuses to confirm terms once a consent was revoked", async () => {
    const { applied } = await flow.approvedLoan("cg-terms");
    await revoke(applied, "cashflow_scoring");
    const response = await flow.t.call(
      applied.did,
      "POST",
      flow.appPath(applied, "/terms"),
      { agree: true, askedForOtherFees: false },
    );
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "CONSENT_REQUIRED" });
    expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
    expect(
      await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.kind, "confirmTerms")),
    ).toHaveLength(0);
  });

  it("refuses to confirm terms for a borrower whose membership is no longer active", async () => {
    const { applied } = await flow.approvedLoan("cg-member");
    const [borrower] = await flow.t.db
      .select({ userId: borrowers.userId })
      .from(borrowers);
    if (!borrower) throw new Error("no borrower");
    await flow.t.admin
      .update(koperasiMembers)
      .set({ status: "pending" })
      .where(
        and(
          eq(koperasiMembers.userId, borrower.userId),
          eq(koperasiMembers.role, "borrower"),
        ),
      );
    const response = await flow.t.call(
      applied.did,
      "POST",
      flow.appPath(applied, "/terms"),
      { agree: true, askedForOtherFees: false },
    );
    expect(response.status).toBe(404);
    expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
  });
});
