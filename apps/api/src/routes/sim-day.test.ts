import { fromUnits, toUnits } from "@lokartha/shared";
import { and, eq, inArray, or } from "drizzle-orm";
import type { PublicClient } from "viem";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { loanIdOf } from "../chain/ids";
import {
  applications,
  auditLog,
  fiatAccounts,
  fiatLedger,
  koperasi,
  qrisSales,
  relayerJobs,
  repayments,
} from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { logger } from "../logger";
import { qrisSalesFor } from "../services/qris-split";
import { runSimDay, type SimDayResult } from "../services/sim-day";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import {
  type Applied,
  createLoanFlow,
  json,
  type LoanFlow,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const DAY_MS = 86_400_000;
/** The contract's `LoanStatus.Repaid`. */
const REPAID = 8;

interface Advanced {
  nowMs: number;
  days: SimDayResult[];
}

describe.skipIf(skip)(
  "the simulated day of a loan",
  { timeout: 90_000 },
  () => {
    let chain: TestChain;
    let flow: LoanFlow;

    beforeAll(async () => {
      chain = await testChain();
      flow = await createLoanFlow(chain, { allowSimClock: true });
    });
    afterAll(async () => {
      await Promise.all([chain.stop(), flow.t.close()]);
    });
    // The days these tests advance move the chain's clock too, and a chain that
    // is days ahead refuses the next test's fresh evidence: each test gets the
    // chain as it was.
    let snapshot: unknown;
    beforeEach(async () => {
      snapshot = await chainRpc("evm_snapshot", []);
      await flow.t.reset();
    });
    afterEach(async () => {
      await chainRpc("evm_revert", [snapshot]);
    });
    const chainRpc = (method: string, params: unknown[]): Promise<unknown> =>
      (
        flow.clients.public.request as unknown as (args: {
          method: string;
          params: unknown[];
        }) => Promise<unknown>
      )({ method, params });

    /** The simulated date the clock is on. */
    const today = (): string =>
      new Date(flow.t.clock.nowMs()).toISOString().slice(0, 10);
    /** Runs the day the clock is on; no loan's day may fail. */
    const runDay = async (): Promise<SimDayResult> => {
      const response = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/day");
      expect(response.status).toBe(200);
      const result = await json<SimDayResult>(response);
      expect(result.failed).toEqual([]);
      return result;
    };
    /** Move one day on and run it. */
    const nextDay = async (): Promise<SimDayResult> => {
      const response = await flow.t.call(
        ADMIN_DID,
        "POST",
        "/admin/sim/advance?runDay=true",
        { days: 1 },
      );
      expect(response.status).toBe(200);
      const [day, ...more] = (await json<Advanced>(response)).days;
      expect(more).toEqual([]);
      if (!day) throw new Error("no day ran");
      expect(day.failed).toEqual([]);
      return day;
    };
    const setSplitBps = (bps: number, applied: Applied) =>
      flow.t.admin
        .update(koperasi)
        .set({ qrisSplitBps: bps })
        .where(eq(koperasi.id, applied.koperasiId));
    const balanceOf = async (applied: Applied): Promise<number> =>
      (
        await json<{ balance: number }>(
          await flow.t.call(applied.did, "GET", "/fiat/me"),
        )
      ).balance;
    const escrowOf = async (applied: Applied): Promise<number | undefined> =>
      (
        await flow.t.db
          .select()
          .from(fiatAccounts)
          .where(
            and(
              eq(fiatAccounts.ownerKind, "koperasi_escrow"),
              eq(fiatAccounts.koperasiId, applied.koperasiId),
            ),
          )
      )[0]?.balance;
    // What the loan's own tests read is scoped to its application, so nothing
    // another test left behind (or a slow run of it) can be counted.
    const salesOf = (applied: Applied) =>
      flow.t.db
        .select()
        .from(qrisSales)
        .where(eq(qrisSales.applicationId, applied.applicationId));
    const repaymentsOf = (applied: Applied) =>
      flow.t.db
        .select()
        .from(repayments)
        .where(eq(repayments.applicationId, applied.applicationId));
    const jobsOf = (applied: Applied) =>
      flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.applicationId, applied.applicationId));
    /** The borrower's account and the koperasi's escrow: the ones the loan moves money through. */
    const accountsOf = async (applied: Applied) => {
      const [application] = await flow.t.db
        .select({ borrowerId: applications.borrowerId })
        .from(applications)
        .where(eq(applications.id, applied.applicationId));
      if (!application) throw new Error("no application");
      return flow.t.db
        .select()
        .from(fiatAccounts)
        .where(
          or(
            eq(fiatAccounts.borrowerId, application.borrowerId),
            and(
              eq(fiatAccounts.ownerKind, "koperasi_escrow"),
              eq(fiatAccounts.koperasiId, applied.koperasiId),
            ),
          ),
        );
    };
    const ledgerOfAll = async (applied: Applied) =>
      flow.t.db
        .select()
        .from(fiatLedger)
        .where(
          inArray(
            fiatLedger.accountId,
            (await accountsOf(applied)).map((row) => row.id),
          ),
        );
    const ledgerOf = async (
      applied: Applied,
      kind: "sales_income" | "sales_refund" | "repayment_qris",
    ) => (await ledgerOfAll(applied)).filter((row) => row.kind === kind);
    const pay = (applied: Applied, amount: number) =>
      flow.t.call(
        applied.did,
        "POST",
        `/loans/${applied.applicationId}/payments`,
        {
          amount,
        },
      );
    const deps = () => ({
      db: flow.t.db,
      client: flow.clients.public,
      clock: flow.t.clock,
      token: chain.deployments.mockIdrx,
    });

    it("collects a tenth of the day's sales and credits the rest to the borrower", async () => {
      const { applied, principal } = await flow.activeLoan("day-split");
      const day = today();
      const gross = qrisSalesFor(loanIdOf(applied.applicationRef), day);
      const cut = Math.floor(gross / 10);
      const income = gross - cut;

      expect(await runDay()).toEqual({
        day,
        loans: 1,
        repaymentsQueued: 1,
        incomeCredited: income,
        refunded: 0,
        casesUpdated: 1,
        notificationsWritten: 0,
        failed: [],
        reconciled: 1,
        alarmsOpened: 0,
        reconcileFailed: [],
      });

      const [sales] = await salesOf(applied);
      expect(sales).toMatchObject({
        applicationId: applied.applicationId,
        simDay: day,
        gross,
        split: cut,
        income,
      });
      const [queued] = await repaymentsOf(applied);
      expect(queued).toMatchObject({
        source: "qris_split",
        amount: cut,
        status: "minting",
        simDay: Math.floor(flow.t.clock.nowMs() / DAY_MS),
      });
      const [job] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, queued?.relayerJobId ?? ""));
      expect(job).toMatchObject({
        kind: "mintToPool",
        sender: "bridge",
        idempotencyKey: `repay:${queued?.id}`,
        applicationId: applied.applicationId,
      });

      // The income is the borrower's at once, with no chain behind it.
      const [credit, ...rest] = await ledgerOf(applied, "sales_income");
      expect(rest).toEqual([]);
      expect(credit).toMatchObject({
        amount: income,
        qrisSalesId: sales?.id,
        relayerJobId: null,
      });
      expect(await balanceOf(applied)).toBe(principal + income);
      // The split is the escrow's only when the chain confirms it.
      expect(await ledgerOf(applied, "repayment_qris")).toHaveLength(0);

      await flow.drainAll();

      expect((await flow.loanOf(applied)).paid).toBe(toUnits(cut));
      expect(
        (await ledgerOf(applied, "repayment_qris")).map((row) => row.amount),
      ).toEqual([cut]);
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      expect(await balanceOf(applied)).toBe(principal + income);
      expect((await repaymentsOf(applied))[0]?.status).toBe("settled");
      await assertLedgerConsistent(flow.t.db);

      const [run] = await flow.t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "sim.day_run"));
      expect(run?.actorUserId).toBe(await flow.t.userId(ADMIN_DID));
      expect(run?.meta).toEqual({
        day,
        loans: 1,
        repaymentsQueued: 1,
        incomeCredited: income,
        refunded: 0,
        casesUpdated: 1,
        notificationsWritten: 0,
        failed: [],
        reconciled: 1,
        alarmsOpened: 0,
        reconcileFailed: [],
      });
    });

    it("collects no more than the week's installment, then nothing once it is paid", async () => {
      const { applied } = await flow.activeLoan("day-cap");
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      // Every sale is more than an installment: the cap alone decides.
      await setSplitBps(10_000, applied);

      const first = await runDay();
      expect(first.repaymentsQueued).toBe(1);
      const [capped] = await salesOf(applied);
      expect(capped?.split).toBe(installment);
      expect(capped?.income).toBe((capped?.gross ?? 0) - installment);
      await flow.drainAll();
      expect((await flow.loanOf(applied)).paidSinceSchedule).toBe(
        toUnits(installment),
      );

      // The week is paid: the next day sells all the same, and keeps it all.
      const next = await nextDay();
      const gross = qrisSalesFor(loanIdOf(applied.applicationRef), next.day);
      expect(next).toEqual({
        day: today(),
        loans: 1,
        repaymentsQueued: 0,
        incomeCredited: gross,
        refunded: 0,
        casesUpdated: 0,
        notificationsWritten: 0,
        failed: [],
        reconciled: 1,
        alarmsOpened: 0,
        reconcileFailed: [],
      });
      expect(await repaymentsOf(applied)).toHaveLength(1);
      const days = await salesOf(applied);
      expect(days.map((row) => row.split).sort()).toEqual([0, installment]);
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
    });

    it("counts a split still on its way as paid", async () => {
      const { applied } = await flow.activeLoan("day-in-flight");
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      await setSplitBps(10_000, applied);

      await runDay();
      // Not drained: the chain has seen none of it, the week is covered all the same.
      const next = await nextDay();
      expect(next.repaymentsQueued).toBe(0);
      await flow.drainAll();
      expect((await flow.loanOf(applied)).paid).toBe(toUnits(installment));
    });

    it("changes nothing when the same day runs again", async () => {
      const { applied } = await flow.activeLoan("day-twice");
      const first = await runDay();
      expect(first.loans).toBe(1);
      const count = async () => ({
        sales: (await salesOf(applied)).length,
        payments: (await repaymentsOf(applied)).length,
        ledger: (await ledgerOfAll(applied)).length,
        jobs: (await jobsOf(applied)).length,
        balance: await balanceOf(applied),
      });
      const before = await count();

      const again = await runDay();
      expect(again).toEqual({
        day: first.day,
        loans: 0,
        repaymentsQueued: 0,
        incomeCredited: 0,
        refunded: 0,
        casesUpdated: 0,
        notificationsWritten: 0,
        failed: [],
        reconciled: 1,
        alarmsOpened: 0,
        reconcileFailed: [],
      });
      expect(await count()).toEqual(before);
    });

    it("books the day once when two runs overlap", async () => {
      const { applied } = await flow.activeLoan("day-race");
      const runs = await Promise.all([runSimDay(deps()), runSimDay(deps())]);
      expect(runs.map((run) => run.loans).sort()).toEqual([0, 1]);
      expect(await salesOf(applied)).toHaveLength(1);
      expect(await repaymentsOf(applied)).toHaveLength(1);
      expect(await ledgerOf(applied, "sales_income")).toHaveLength(1);
      await flow.drainAll();
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
    });

    it("leaves a defaulted loan its whole sales, and a repaid loan none", async () => {
      const { applied } = await flow.activeLoan("day-defaulted");
      // The chain's `getLoan`, answering Repaid.
      const repaidChain = (): PublicClient => {
        const client = flow.clients.public;
        const read = client.readContract as unknown as (args: {
          functionName: string;
        }) => Promise<Record<string, unknown>>;
        return {
          ...client,
          readContract: async (args: { functionName: string }) => {
            const result = await read(args);
            return args.functionName === "getLoan"
              ? { ...result, status: REPAID }
              : result;
          },
        } as unknown as PublicClient;
      };

      // The chain has closed the loan: nothing is sold for it.
      const repaid = await runSimDay({ ...deps(), client: repaidChain() });
      expect(repaid.loans).toBe(0);
      expect(await salesOf(applied)).toHaveLength(0);

      // The officer marks the loan defaulted, on chain.
      await flow.defaultLoan(applied);
      const defaulted = await runSimDay(deps());
      const [sales] = await salesOf(applied);
      expect(defaulted).toEqual({
        day: today(),
        loans: 1,
        repaymentsQueued: 0,
        incomeCredited: sales?.gross,
        refunded: 0,
        casesUpdated: 1,
        notificationsWritten: 1,
        failed: [],
        reconciled: 1,
        alarmsOpened: 0,
        reconcileFailed: [],
      });
      expect(sales?.split).toBe(0);
      expect(await repaymentsOf(applied)).toHaveLength(0);
      expect(await ledgerOf(applied, "sales_income")).toHaveLength(1);
    });

    /**
     * The chain refuses the split's mint: its job is marked reverted, as the
     * relayer does for a transaction that reverted, and nothing reaches the chain.
     */
    async function rejectSplit(applied: Applied): Promise<void> {
      const split = (await repaymentsOf(applied)).find(
        (row) => row.source === "qris_split" && row.status === "minting",
      );
      if (!split?.relayerJobId) throw new Error("no split on its way");
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "reverted" })
        .where(eq(relayerJobs.id, split.relayerJobId));
    }
    const rejectedOf = async (applied: Applied) =>
      (await repaymentsOf(applied)).filter((row) => row.status === "rejected");

    it("queues a rejected split again, for the same day, on the next run", async () => {
      const { applied, principal } = await flow.activeLoan("day-requeue");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      const first = await runDay();
      await rejectSplit(applied);
      // The chain took nothing; the run settles the rejected split, though the day is booked.

      const again = await runDay();
      expect(again).toEqual({
        day: first.day,
        loans: 0,
        repaymentsQueued: 1,
        incomeCredited: 0,
        refunded: 0,
        casesUpdated: 0,
        notificationsWritten: 0,
        failed: [],
        reconciled: 1,
        alarmsOpened: 0,
        reconcileFailed: [],
      });
      const rows = await repaymentsOf(applied);
      expect(rows.map((row) => row.status).sort()).toEqual([
        "minting",
        "rejected",
      ]);
      const [live] = rows.filter((row) => row.status === "minting");
      expect(live).toMatchObject({
        source: "qris_split",
        amount: installment,
        simDay: (await rejectedOf(applied))[0]?.simDay,
      });
      // Run again: the replacement is live, nothing more is done.
      expect(await runDay()).toMatchObject({
        repaymentsQueued: 0,
        refunded: 0,
      });

      await flow.drainAll();
      expect((await flow.loanOf(applied)).paid).toBe(toUnits(installment));
      expect(await ledgerOf(applied, "sales_refund")).toHaveLength(0);
      const [sales] = await salesOf(applied);
      expect(await balanceOf(applied)).toBe(principal + (sales?.income ?? 0));
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
    });

    it("gives back to the borrower the part of a rejected split the loan no longer takes", async () => {
      const { applied, principal } = await flow.activeLoan("day-refund-part");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      await runDay();
      await rejectSplit(applied);
      // The borrower pays half of the week themselves meanwhile.
      const half = Math.floor(installment / 2);
      expect((await pay(applied, half)).status).toBe(202);
      await flow.drainAll();

      const result = await runDay();
      expect(result).toMatchObject({
        repaymentsQueued: 1,
        refunded: half,
        failed: [],
      });
      const [live] = (await repaymentsOf(applied)).filter(
        (row) => row.status === "minting",
      );
      expect(live?.amount).toBe(installment - half);
      const [credit] = await ledgerOf(applied, "sales_refund");
      expect(credit).toMatchObject({
        amount: half,
        relayerJobId: null,
        qrisSalesId: null,
        repaymentId: (await rejectedOf(applied))[0]?.id,
      });
      await flow.drainAll();
      expect((await flow.loanOf(applied)).paid).toBe(toUnits(installment));
      const [sales] = await salesOf(applied);
      expect(await balanceOf(applied)).toBe(
        principal + (sales?.income ?? 0) - half + half,
      );
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      // A second run refunds nothing more.
      expect(await runDay()).toMatchObject({
        repaymentsQueued: 0,
        refunded: 0,
      });
      expect(await ledgerOf(applied, "sales_refund")).toHaveLength(1);
      await assertLedgerConsistent(flow.t.db);
    });

    it("refunds a rejected split whole when the loan was paid off meanwhile", async () => {
      const { applied, principal } = await flow.activeLoan("day-refund-whole");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      await runDay();
      await rejectSplit(applied);
      // The borrower pays the whole loan off.
      const due = fromUnits((await flow.loanOf(applied)).totalDue);
      expect((await pay(applied, due)).status).toBe(202);
      await flow.drainAll();
      expect((await flow.loanOf(applied)).status).toBe(REPAID);
      expect(await flow.dbStatus(applied)).toBe("repaid");

      const result = await runDay();
      expect(result).toMatchObject({
        loans: 0,
        repaymentsQueued: 0,
        refunded: installment,
        failed: [],
      });
      const [credit] = await ledgerOf(applied, "sales_refund");
      expect(credit?.amount).toBe(installment);
      const [sales] = await salesOf(applied);
      expect(await balanceOf(applied)).toBe(
        principal + (sales?.income ?? 0) - due + installment,
      );
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      expect(
        (await repaymentsOf(applied)).filter((row) => row.status === "minting"),
      ).toHaveLength(0);
      await assertLedgerConsistent(flow.t.db);

      // Settled: a paid-off loan is not looked at again, so no chain read is made for it.
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const broken = {
        ...flow.clients.public,
        readContract: async () => {
          throw new Error("rpc down");
        },
      } as unknown as PublicClient;
      expect(await runSimDay({ ...deps(), client: broken })).toMatchObject({
        loans: 0,
        refunded: 0,
        failed: [],
      });
      // The only failure is the koperasi's own reconciliation, which reads the chain.
      expect(warn.mock.calls.map(([event]) => event)).toEqual([
        "reconcile_failed",
      ]);
    });

    it("finds a rejected split on a repaid loan even when an earlier split of its day was refunded", async () => {
      const { applied, principal } = await flow.activeLoan("day-stranded");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      const half = Math.floor(installment / 2);
      // S1 is rejected and half of it refunded; S2 takes the other half over.
      await runDay();
      await rejectSplit(applied);
      expect((await pay(applied, half)).status).toBe(202);
      await flow.drainAll();
      expect(await runDay()).toMatchObject({
        repaymentsQueued: 1,
        refunded: half,
      });
      // S2 is rejected too, and the borrower pays the loan off before it is settled.
      await rejectSplit(applied);
      const due = fromUnits((await flow.loanOf(applied)).totalDue) - half;
      expect((await pay(applied, due)).status).toBe(202);
      await flow.drainAll();
      expect((await flow.loanOf(applied)).status).toBe(REPAID);
      expect(await flow.dbStatus(applied)).toBe("repaid");

      expect(await runDay()).toMatchObject({
        loans: 0,
        repaymentsQueued: 0,
        refunded: installment - half,
        failed: [],
      });
      expect(
        (await ledgerOf(applied, "sales_refund"))
          .map((row) => row.amount)
          .sort(),
      ).toEqual([half, installment - half].sort());
      const [sales] = await salesOf(applied);
      expect(await balanceOf(applied)).toBe(
        principal + (sales?.income ?? 0) - half - due + installment,
      );
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
      // Nothing is left to find.
      expect(await runDay()).toMatchObject({
        refunded: 0,
        failed: [],
      });
    });

    /** A `sales_refund` entry put straight to the ledger, for what the database lets through. */
    const refund = async (
      applied: Applied,
      amount: number,
      repaymentId: string | undefined,
    ): Promise<string> => {
      const [account] = (await accountsOf(applied)).filter(
        (row) => row.ownerKind === "borrower",
      );
      if (!account) throw new Error("no borrower account");
      return flow.t.db
        .insert(fiatLedger)
        .values({
          accountId: account.id,
          kind: "sales_refund",
          amount,
          balanceAfter: account.balance + amount,
          repaymentId,
          idempotencyKey: `refund:${Math.random()}`,
        })
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
    };
    const NOT_OWED = "a sales_refund entry must give the borrower back";

    it("takes a sales_refund only for a reverted split, as much as no live split took over", async () => {
      const { applied } = await flow.activeLoan("day-refund-guard");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      await runDay();
      const [split] = await repaymentsOf(applied);
      if (!split) throw new Error("no split");
      // The split is still on its way: nothing is owed back.
      expect(await refund(applied, installment, split.id)).toContain(NOT_OWED);
      expect(await refund(applied, installment, undefined)).toContain(
        "fiat_ledger_refund_check",
      );
      // Rejected, only the whole of it is owed, never more or less.
      await rejectSplit(applied);
      await flow.t.admin
        .update(repayments)
        .set({ status: "rejected" })
        .where(eq(repayments.id, split.id));
      expect(await refund(applied, installment + 1, split.id)).toContain(
        NOT_OWED,
      );
      expect(await refund(applied, installment - 1, split.id)).toContain(
        NOT_OWED,
      );
      expect(await refund(applied, installment, split.id)).toBe("accepted");
      expect(await refund(applied, installment, split.id)).toContain(
        "fiat_ledger_repayment_id_unique",
      );
    });

    it("refuses a refund of a split the chain took, though it is marked rejected", async () => {
      const { applied } = await flow.activeLoan("day-refund-relabel");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      await runDay();
      await flow.drainAll();
      const [split] = await repaymentsOf(applied);
      if (!split) throw new Error("no split");
      expect(split.status).toBe("settled");
      await flow.t.admin
        .update(repayments)
        .set({ status: "rejected" })
        .where(eq(repayments.id, split.id));
      expect(await refund(applied, installment, split.id)).toContain(NOT_OWED);
      expect(await refund(applied, 1, split.id)).toContain(NOT_OWED);
      expect(await ledgerOf(applied, "sales_refund")).toHaveLength(0);
    });

    it("never gives back more of a day's split than it took, whichever of its rejected splits is cited", async () => {
      const { applied } = await flow.activeLoan("day-refund-chain");
      await setSplitBps(10_000, applied);
      const installment = fromUnits(
        (await flow.loanOf(applied)).weeklyInstallment,
      );
      const half = Math.floor(installment / 2);
      // S1 is rejected; the borrower pays half the week; S2 takes the other half over.
      await runDay();
      await rejectSplit(applied);
      expect((await pay(applied, half)).status).toBe(202);
      await flow.drainAll();
      expect(await runDay()).toMatchObject({
        repaymentsQueued: 1,
        refunded: half,
      });
      // S2 is rejected too, and S3 takes all of it over: nothing more is owed.
      await rejectSplit(applied);
      expect(await runDay()).toMatchObject({
        repaymentsQueued: 1,
        refunded: 0,
      });
      const rejected = await rejectedOf(applied);
      const first = rejected.find((row) => row.amount === installment);
      const second = rejected.find((row) => row.amount === installment - half);
      if (!first || !second) throw new Error("no rejected splits");

      expect(await ledgerOf(applied, "sales_refund")).toHaveLength(1);
      // S1 was refunded once; S2 cannot be claimed for what S1 already gave back or S3 holds.
      expect(await refund(applied, half, first.id)).toContain(
        "fiat_ledger_repayment_id_unique",
      );
      expect(await refund(applied, 1, second.id)).toContain(NOT_OWED);
      expect(await refund(applied, installment - half, second.id)).toContain(
        NOT_OWED,
      );

      await flow.drainAll();
      expect((await flow.loanOf(applied)).paid).toBe(toUnits(installment));
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
    });

    it("goes on with the other loans when one loan's day fails", async () => {
      const { applied } = await flow.activeLoan("day-failure");
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const broken = {
        ...flow.clients.public,
        readContract: async () => {
          throw new Error("rpc down");
        },
      } as unknown as PublicClient;
      const result = await runSimDay({ ...deps(), client: broken });
      expect(result).toEqual({
        day: today(),
        loans: 0,
        repaymentsQueued: 0,
        incomeCredited: 0,
        refunded: 0,
        casesUpdated: 0,
        notificationsWritten: 0,
        failed: [applied.applicationId],
        reconciled: 0,
        alarmsOpened: 0,
        reconcileFailed: [applied.koperasiId],
      });
      expect(warn).toHaveBeenCalledWith("sim_day_loan_failed", {
        subjectKind: "loan",
        subjectId: applied.applicationId,
        reason: "Error",
        message: "rpc down",
      });
      expect(warn).toHaveBeenCalledWith("sim_day_collections_failed", {
        subjectKind: "loan",
        subjectId: applied.applicationId,
        reason: "Error",
        message: "rpc down",
      });
      warn.mockRestore();
      // Nothing was booked, so the next run sells the day.
      expect(await salesOf(applied)).toHaveLength(0);
      expect(await runSimDay(deps())).toMatchObject({ loans: 1, failed: [] });
    });

    it("logs a failure's short message, never an RPC error's URL", async () => {
      await flow.activeLoan("day-log");
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const failing = (error: Error): PublicClient =>
        ({
          ...flow.clients.public,
          readContract: async () => {
            throw error;
          },
        }) as unknown as PublicClient;
      // viem: a short message, and the details (URL included) after it.
      await runSimDay({
        ...deps(),
        client: failing(
          Object.assign(
            new Error(
              "HTTP request failed.\n\nURL: https://rpc.example/key123",
            ),
            { shortMessage: "HTTP request failed." },
          ),
        ),
      });
      // Anything else: the first line.
      await runSimDay({
        ...deps(),
        client: failing(
          new Error("connection lost\nat https://rpc.example/key123"),
        ),
      });
      const logged = warn.mock.calls.map(([, fields]) => fields);
      // Each run logs the sales and the collection case of the loan, and the koperasi's reconciliation.
      expect(logged).toEqual([
        expect.objectContaining({ message: "HTTP request failed." }),
        expect.objectContaining({ message: "HTTP request failed." }),
        expect.objectContaining({ message: "HTTP request failed." }),
        expect.objectContaining({ message: "connection lost" }),
        expect.objectContaining({ message: "connection lost" }),
        expect.objectContaining({ message: "connection lost" }),
      ]);
      expect(JSON.stringify(logged)).not.toContain("rpc.example");
    });

    it("sells the day even when settling a rejected split fails, and settles it on the next run", async () => {
      const { applied } = await flow.activeLoan("day-refund-failure");
      await setSplitBps(10_000, applied);
      await runDay();
      await rejectSplit(applied);
      const next = await flow.t.call(ADMIN_DID, "POST", "/admin/sim/advance", {
        days: 1,
      });
      expect(next.status).toBe(200);

      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      // The chain answers the settling's read with an error, and every read after it.
      const real = flow.clients.public;
      let reads = 0;
      const flaky = {
        ...real,
        readContract: async (args: unknown) => {
          reads += 1;
          if (reads === 1) throw new Error("rpc down");
          return (
            real.readContract as unknown as (args: unknown) => Promise<unknown>
          )(args);
        },
      } as unknown as PublicClient;
      const result = await runSimDay({ ...deps(), client: flaky });
      expect(result).toMatchObject({ loans: 1, refunded: 0, failed: [] });
      expect(warn).toHaveBeenCalledWith("sim_day_refund_failed", {
        subjectKind: "loan",
        subjectId: applied.applicationId,
        reason: "Error",
        message: "rpc down",
      });
      warn.mockRestore();
      expect(await salesOf(applied)).toHaveLength(2);
      expect(await ledgerOf(applied, "sales_refund")).toHaveLength(0);

      // The next run settles it.
      expect(await runSimDay(deps())).toMatchObject({
        loans: 0,
        failed: [],
      });
      await flow.drainAll();
      await assertLedgerConsistent(flow.t.db);
    });

    it("sells every day of an advance that runs the days", async () => {
      const { applied } = await flow.activeLoan("day-span");
      const response = await flow.t.call(
        ADMIN_DID,
        "POST",
        "/admin/sim/advance?runDay=true",
        { days: 7 },
      );
      expect(response.status).toBe(200);
      const { days } = await json<Advanced>(response);
      expect(days).toHaveLength(7);
      expect(days.every((run) => run.loans === 1)).toBe(true);
      expect(days.flatMap((run) => run.failed)).toEqual([]);
      const sold = await salesOf(applied);
      expect(sold).toHaveLength(7);
      expect(new Set(sold.map((row) => row.simDay)).size).toBe(7);
      expect(
        sold.every((row) => row.applicationId === applied.applicationId),
      ).toBe(true);
      const runs = await flow.t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "sim.day_run"));
      expect(runs).toHaveLength(7);
      await flow.drainAll();
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);
    });

    it("repays a whole loan from splits and manual payments funded by the principal and the sales income", async () => {
      const { applied, principal } = await flow.activeLoan("day-e2e");
      // A small share: the weeks' installments need the borrower's own payments too.
      await setSplitBps(300, applied);
      const start = await flow.loanOf(applied);
      const installment = fromUnits(start.weeklyInstallment);
      const weeks = start.scheduleWeeks;
      let income = 0;
      let manual = 0;

      for (let day = 0; day < weeks * 7; day++) {
        const ran = day === 0 ? await runDay() : await nextDay();
        income += ran.incomeCredited;
        await flow.drainAll();
        if (day % 7 !== 6) continue;
        // The end of a week: the borrower pays what the splits did not cover.
        const loan = await flow.loanOf(applied);
        const lacking = installment * ((day + 1) / 7) - fromUnits(loan.paid);
        if (lacking <= 0) continue;
        expect((await pay(applied, lacking)).status).toBe(202);
        manual += lacking;
        await flow.drainAll();
      }

      const loan = await flow.loanOf(applied);
      expect(loan.status).toBe(REPAID);
      expect(loan.paid).toBe(loan.totalDue);
      expect(await flow.dbStatus(applied)).toBe("repaid");
      expect(manual).toBeGreaterThan(0);
      // Everything the borrower paid came out of the account the principal and the income filled.
      expect(manual).toBeLessThanOrEqual(principal + income);

      const payments = await repaymentsOf(applied);
      expect(payments.every((row) => row.status === "settled")).toBe(true);
      const bySource = (source: string): number =>
        payments
          .filter((row) => row.source === source)
          .reduce((sum, row) => sum + row.amount, 0);
      expect(bySource("va_manual")).toBe(manual);
      expect(bySource("qris_split")).toBeGreaterThan(0);
      expect(bySource("va_manual") + bySource("qris_split")).toBe(
        fromUnits(loan.totalDue),
      );
      // The borrower's account: the principal and the sales income, less what they paid.
      expect(await balanceOf(applied)).toBe(principal + income - manual);
      expect(await escrowOf(applied)).toBe(
        fromUnits(await flow.idleCash(applied.pool)),
      );
      await assertLedgerConsistent(flow.t.db);

      // Nothing is sold for a loan that is paid off.
      const after = await nextDay();
      expect(after).toMatchObject({ loans: 0, repaymentsQueued: 0 });
    }, 240_000);

    it("takes a sales_income entry only as the income of its own sales", async () => {
      const { applied } = await flow.activeLoan("day-ledger");
      await runDay();
      const [sales] = await salesOf(applied);
      const [credit] = await ledgerOf(applied, "sales_income");
      const accounts = await accountsOf(applied);
      const escrow = accounts.find(
        (row) => row.ownerKind === "koperasi_escrow",
      );
      const borrower = accounts.find((row) => row.ownerKind === "borrower");
      if (!sales || !credit || !escrow || !borrower)
        throw new Error("no sales");
      const entry = (values: Partial<typeof fiatLedger.$inferInsert>) =>
        flow.t.db
          .insert(fiatLedger)
          .values({
            accountId: borrower.id,
            kind: "sales_income",
            amount: 1,
            balanceAfter: borrower.balance + 1,
            qrisSalesId: sales.id,
            idempotencyKey: `bad:${Math.random()}`,
            ...values,
          })
          .then(
            () => "accepted",
            (error: unknown) => errorChain(error),
          );

      // Sales not yet credited: one that earned 1,000 Rupiah.
      const [other] = await flow.t.admin
        .insert(qrisSales)
        .values({
          applicationId: applied.applicationId,
          simDay: "2026-01-01",
          gross: 1_000,
          split: 0,
          income: 1_000,
        })
        .returning();
      if (!other) throw new Error("no sales");

      // The sales are credited once, for what they earned, to a borrower.
      expect(await entry({})).toContain("fiat_ledger_qris_sales_id_unique");
      expect(await entry({ qrisSalesId: other.id, amount: 999 })).toContain(
        "must credit the income of the sales it cites",
      );
      expect(
        await entry({ qrisSalesId: other.id, accountId: escrow.id }),
      ).toContain(
        "an entry of kind sales_income must credit a borrower account",
      );
      expect(await entry({ qrisSalesId: other.id, amount: -1_000 })).toContain(
        "an entry of kind sales_income must credit a borrower account",
      );
      // It cites the sales and no job; any other kind cites a job and no sales.
      const [job] = await jobsOf(applied);
      expect(await entry({ relayerJobId: job?.id })).toContain(
        "fiat_ledger_job_check",
      );
      expect(await entry({ qrisSalesId: null })).toContain(
        "fiat_ledger_sales_check",
      );
      expect(await entry({ kind: "disbursement", relayerJobId: null })).toMatch(
        /fiat_ledger_(job|sales)_check/,
      );
      // And one for the right amount stands.
      expect(
        await entry({
          qrisSalesId: other.id,
          amount: 1_000,
          balanceAfter: borrower.balance + 1_000,
        }),
      ).toBe("accepted");
      expect(await balanceOf(applied)).toBe(borrower.balance + 1_000);
      await assertLedgerConsistent(flow.t.db);
    });
  },
);
