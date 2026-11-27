import { fromUnits, toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import type { PublicClient } from "viem";
import { keccak256, stringToBytes } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loanIdOf } from "../chain/ids";
import { fixedClock } from "../clock";
import {
  applications,
  auditLog,
  chainCommitments,
  koperasi,
  loanTerms,
  relayerJobs,
} from "../db/schema";
import { confirmTerms } from "../services/terms";
import { seedBorrowerMember, testConfig } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  CHAIN_STATUS,
  createLoanFlow,
  json,
  type LoanFlow,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const CLAUSE =
  "Semua pembayaran wajib lewat potongan QRIS atau VA escrow koperasi.";

interface TermsBody {
  principal: number;
  weeklyInstallment: number;
  termWeeks: number;
  totalDue: number;
  totalInterest: number;
  effectiveAprBps: number;
  schedule: { week: number; dueDate: string; installment: number }[];
  clause: string;
}

describe.skipIf(skip)("terms", () => {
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

  const termsPath = (applied: Applied): string =>
    flow.appPath(applied, "/terms");
  const confirm = (applied: Applied, body: unknown) =>
    flow.t.call(applied.did, "POST", termsPath(applied), body);

  it("shows the borrower what the loan costs, before and without any chain write", async () => {
    const { applied, principal } = await flow.approvedLoan("terms-view");
    const response = await flow.t.call(applied.did, "GET", termsPath(applied));
    expect(response.status).toBe(200);
    const terms = await json<TermsBody>(response);

    expect(terms.principal).toBe(principal);
    expect(terms.termWeeks).toBe(8);
    expect(terms.clause).toBe(CLAUSE);
    expect(terms.schedule).toHaveLength(8);
    expect(terms.schedule.map((row) => row.week)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    // The tests run on a frozen clock (2026-11-01): the first week is due a week later.
    expect(terms.schedule[0]?.dueDate).toBe("2026-11-08");
    expect(terms.schedule[7]?.dueDate).toBe("2026-12-27");
    for (const row of terms.schedule) {
      expect(row.installment).toBe(terms.weeklyInstallment);
    }
    expect(terms.totalDue).toBe(terms.weeklyInstallment * 8);
    expect(terms.totalInterest).toBe(terms.totalDue - principal);
    expect(terms.totalInterest).toBeGreaterThan(0);
    // An 18% to 24% nominal APR compounds weekly: the effective rate is above it.
    expect(terms.effectiveAprBps).toBeGreaterThan(1800);
    expect(terms.effectiveAprBps).toBeLessThan(3000);
    expect(Number.isInteger(terms.weeklyInstallment)).toBe(true);
    // Reading the terms writes nothing.
    expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
  });

  it("matches what the pool books at disbursement", async () => {
    const { applied, principal } = await flow.approvedLoan("terms-match");
    const shown = await json<TermsBody>(
      await flow.t.call(applied.did, "GET", termsPath(applied)),
    );

    expect(
      (await confirm(applied, { agree: true, askedForOtherFees: false }))
        .status,
    ).toBe(202);
    await flow.drainAll();

    const loan = await flow.loanOf(applied);
    expect(loan.status).toBe(CHAIN_STATUS.Active);
    expect(fromUnits(loan.weeklyInstallment)).toBe(shown.weeklyInstallment);
    expect(fromUnits(loan.totalDue)).toBe(shown.totalDue);
    expect(loan.principal).toBe(toUnits(principal));
    expect(loan.termWeeks).toBe(shown.termWeeks);
  });

  it("stores the confirmation, commits the terms and pays out through the jobs", async () => {
    const { applied, principal } = await flow.approvedLoan("terms-confirm");
    const shown = await json<TermsBody>(
      await flow.t.call(applied.did, "GET", termsPath(applied)),
    );
    const response = await confirm(applied, {
      agree: true,
      askedForOtherFees: true,
    });
    expect(response.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(response);

    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "confirmTerms",
      status: "queued",
      sender: "relayer",
      idempotencyKey: `confirmTerms:${applied.applicationId}`,
      applicationId: applied.applicationId,
    });
    const [stored] = await flow.t.db.select().from(loanTerms);
    expect(stored).toMatchObject({
      applicationId: applied.applicationId,
      principal,
      termWeeks: 8,
      weeklyInstallment: shown.weeklyInstallment,
      totalDue: shown.totalDue,
      askedForOtherFees: true,
    });
    expect(stored?.confirmedAt).toBeInstanceOf(Date);
    expect(stored?.schedule).toHaveLength(8);
    // Nothing moves until the pool confirms.
    expect(await flow.dbStatus(applied)).toBe("approved");

    const [commitment] = await flow.t.db
      .select()
      .from(chainCommitments)
      .where(eq(chainCommitments.id, stored?.termsCommitmentId ?? ""));
    expect(commitment).toMatchObject({ kind: "terms" });
    expect(commitment?.preimageHash).toBe(
      keccak256(
        stringToBytes(
          // canonicalJson sorts the keys.
          `{"applicationId":"${applied.applicationId}","askedForOtherFees":true,"principal":${principal},"termWeeks":8,"totalDue":${shown.totalDue},"weeklyInstallment":${shown.weeklyInstallment}}`,
        ),
      ),
    );

    await flow.drainAll();
    const loan = await flow.loanOf(applied);
    expect(loan.termsCommitment).toBe(commitment?.commitment);
    expect(loan.status).toBe(CHAIN_STATUS.Active);
    expect(await flow.dbStatus(applied)).toBe("active");
    // Once confirmed, the borrower keeps seeing the terms they confirmed.
    const after = await flow.t.call(applied.did, "GET", termsPath(applied));
    expect(after.status).toBe(200);
    expect(await json(after)).toEqual(shown);

    const jobs = await flow.t.db.select().from(relayerJobs);
    const keyed = Object.fromEntries(
      jobs.map((row) => [row.idempotencyKey, row]),
    );
    const disburse = keyed[`disburse:${applied.applicationId}`];
    expect(disburse).toMatchObject({
      kind: "disburse",
      status: "confirmed",
      sender: "relayer",
    });
    // The pool is told the salted reference of the borrower's account.
    expect((disburse?.args as string[] | undefined)?.[0]).toBe(
      loanIdOf(applied.applicationRef),
    );
    expect((disburse?.args as string[] | undefined)?.[1]).toBe(
      stored?.offRampRef,
    );
    expect(keyed[`burn:${applied.applicationId}`]).toMatchObject({
      kind: "burnFrom",
      status: "confirmed",
      sender: "bridge",
    });
    const audited = await flow.t.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.objectId, applied.applicationId));
    expect(audited.map((entry) => entry.action)).toEqual(
      expect.arrayContaining([
        "terms.confirmed",
        "loan.disbursed",
        "fiat.credited",
      ]),
    );
  });

  describe("before the pool could refuse the disbursement", () => {
    /** The real chain, except for the reads `override` answers. */
    const withChain = (
      override: (name: string) => unknown | undefined,
    ): PublicClient =>
      new Proxy(flow.clients.public, {
        get(target, property, receiver) {
          if (property === "readContract") {
            return (args: { functionName: string }) =>
              override(args.functionName) ?? target.readContract(args as never);
          }
          if (property === "getBlock") {
            return async () => ({
              timestamp:
                override("blockTimestamp") ??
                (await target.getBlock()).timestamp,
            });
          }
          return Reflect.get(target, property, receiver);
        },
      });

    const attempt = async (applied: Applied, client: PublicClient) => {
      const [application] = await flow.t.db
        .select()
        .from(applications)
        .where(eq(applications.id, applied.applicationId));
      if (!application) throw new Error("no application");
      return confirmTerms(
        {
          db: flow.t.db,
          config: testConfig,
          clock: fixedClock(Date.UTC(2026, 10, 1)),
          client,
        },
        {
          application,
          userId: await flow.t.userId(applied.did),
          askedForOtherFees: false,
        },
      );
    };

    it("refuses an approval that is about to run out (APPROVAL_TOO_OLD)", async () => {
      const { applied } = await flow.approvedLoan("terms-old");
      const { approvedAt } = await flow.loanOf(applied);
      const day = 86_400n;
      // An hour short of the pool's 14 days is too late; a bit earlier is not.
      await expect(
        attempt(
          applied,
          withChain((name) =>
            name === "blockTimestamp"
              ? approvedAt + 14n * day - 3_600n
              : undefined,
          ),
        ),
      ).rejects.toMatchObject({ status: 409, code: "APPROVAL_TOO_OLD" });
      expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
      expect(
        await flow.t.db
          .select()
          .from(relayerJobs)
          .where(eq(relayerJobs.kind, "confirmTerms")),
      ).toHaveLength(0);
      await expect(
        attempt(
          applied,
          withChain((name) =>
            name === "blockTimestamp"
              ? approvedAt + 14n * day - 3_601n
              : undefined,
          ),
        ),
      ).resolves.toHaveProperty("jobId");
    });

    it("refuses when the pool has less idle cash than the principal (POOL_CASH_INSUFFICIENT)", async () => {
      const { applied, principal } = await flow.approvedLoan("terms-cash");
      await expect(
        attempt(
          applied,
          withChain((name) =>
            name === "idleCash" ? toUnits(principal) - 1n : undefined,
          ),
        ),
      ).rejects.toMatchObject({ status: 409, code: "POOL_CASH_INSUFFICIENT" });
      expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
      await expect(
        attempt(
          applied,
          withChain((name) =>
            name === "idleCash" ? toUnits(principal) : undefined,
          ),
        ),
      ).resolves.toHaveProperty("jobId");
    });

    it("refuses while the pool is paused (POOL_PAUSED)", async () => {
      const { applied } = await flow.approvedLoan("terms-paused");
      await expect(
        attempt(
          applied,
          withChain((name) => (name === "paused" ? true : undefined)),
        ),
      ).rejects.toMatchObject({ status: 409, code: "POOL_PAUSED" });
      expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
    });

    it("refuses a principal above the pool's share of its value (LOAN_EXCEEDS_POOL_SHARE)", async () => {
      const { applied, principal } = await flow.approvedLoan("terms-share");
      // maxLoanBps is 20%: the pool must be worth five times the principal.
      const fiveTimes = toUnits(principal) * 5n;
      await expect(
        attempt(
          applied,
          withChain((name) =>
            name === "poolValue" ? fiveTimes - 1n : undefined,
          ),
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "LOAN_EXCEEDS_POOL_SHARE",
      });
      expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
      await expect(
        attempt(
          applied,
          withChain((name) => (name === "poolValue" ? fiveTimes : undefined)),
        ),
      ).resolves.toHaveProperty("jobId");
    });
  });

  it("says the pool is not ready when the koperasi has none", async () => {
    const { applied } = await flow.approvedLoan("terms-nopool");
    await flow.t.admin.update(koperasi).set({ poolAddress: null });
    const read = await flow.t.call(applied.did, "GET", termsPath(applied));
    expect(read.status).toBe(409);
    expect(await json(read)).toEqual({ error: "POOL_NOT_READY" });
  });

  it("does not take a second confirmation", async () => {
    const { applied } = await flow.approvedLoan("terms-twice");
    const body = { agree: true, askedForOtherFees: false };
    expect((await confirm(applied, body)).status).toBe(202);
    const again = await confirm(applied, body);
    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: "INVALID_STATUS" });
    expect(await flow.t.db.select().from(loanTerms)).toHaveLength(1);
    await flow.drainAll();
    // And not after the loan is active either.
    const late = await confirm(applied, body);
    expect(late.status).toBe(409);
  });

  it("needs the literal yes and an answer about other fees", async () => {
    const { applied } = await flow.approvedLoan("terms-body");
    for (const body of [
      { agree: false, askedForOtherFees: false },
      { agree: "true", askedForOtherFees: false },
      { agree: true },
      { askedForOtherFees: false },
      { agree: true, askedForOtherFees: "no" },
      { agree: true, askedForOtherFees: false, extra: 1 },
    ]) {
      expect((await confirm(applied, body)).status, JSON.stringify(body)).toBe(
        400,
      );
    }
    expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
  });

  it("is for the owner of an approved application only", async () => {
    const { applied } = await flow.approvedLoan("terms-owner");
    const body = { agree: true, askedForOtherFees: false };
    // Another member of the same koperasi, and the staff, see nothing.
    const other = "did:privy:terms-owner-other";
    await seedBorrowerMember(
      flow.t,
      applied.koperasiId,
      applied.managerDid,
      other,
    );
    for (const did of [other, applied.officerDid, applied.managerDid]) {
      expect((await flow.t.call(did, "GET", termsPath(applied))).status).toBe(
        404,
      );
      expect(
        (await flow.t.call(did, "POST", termsPath(applied), body)).status,
      ).toBe(404);
    }
    expect((await flow.t.call(null, "GET", termsPath(applied))).status).toBe(
      401,
    );
    expect(await flow.t.db.select().from(loanTerms)).toHaveLength(0);
  });

  it("refuses an application that is not approved", async () => {
    const setup = await flow.provision("terms-early");
    await flow.fund(setup.pool, 100_000_000, "terms-early");
    const applied = await flow.apply(setup, "terms-early");
    const read = await flow.t.call(applied.did, "GET", termsPath(applied));
    expect(read.status).toBe(409);
    expect(await json(read)).toEqual({ error: "INVALID_STATUS" });
    const sent = await confirm(applied, {
      agree: true,
      askedForOtherFees: false,
    });
    expect(sent.status).toBe(409);
    const [row] = await flow.t.db
      .select({ status: applications.status })
      .from(applications);
    expect(row?.status).toBe("submitted");
  });

  it("lists the applications whose borrower was asked for other fees, without names", async () => {
    const yes = await flow.approvedLoan("terms-fees-yes");
    expect(
      (await confirm(yes.applied, { agree: true, askedForOtherFees: true }))
        .status,
    ).toBe(202);
    await flow.drainAll();
    const path = `/koperasi/${yes.applied.koperasiId}/reports/other-fees`;
    const report = await flow.t.call(yes.applied.managerDid, "GET", path);
    expect(report.status).toBe(200);
    const body = await json<{
      reports: {
        applicationId: string;
        askedForOtherFees: boolean;
        confirmedAt: string;
      }[];
    }>(report);
    expect(body.reports).toEqual([
      {
        applicationId: yes.applied.applicationId,
        askedForOtherFees: true,
        confirmedAt: new Date(Date.UTC(2026, 10, 1)).toISOString(),
      },
    ]);
    // Staff other than the manager, and the borrower, are not told.
    for (const did of [yes.applied.officerDid, yes.applied.did]) {
      expect((await flow.t.call(did, "GET", path)).status).toBe(404);
    }
  });

  it("leaves out the borrowers who were not asked for other fees", async () => {
    const no = await flow.approvedLoan("terms-fees-no");
    expect(
      (await confirm(no.applied, { agree: true, askedForOtherFees: false }))
        .status,
    ).toBe(202);
    const report = await flow.t.call(
      no.applied.managerDid,
      "GET",
      `/koperasi/${no.applied.koperasiId}/reports/other-fees`,
    );
    expect(await json(report)).toEqual({ reports: [] });
  });
});
