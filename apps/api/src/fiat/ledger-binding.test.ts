import { randomBytes, randomUUID } from "node:crypto";
import { fromUnits } from "@lokartha/shared";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../db/rows";
import {
  applications,
  fiatAccounts,
  fiatDeposits,
  fiatLedger,
  qrisSales,
  relayerJobs,
  repayments,
  users,
  withdrawals,
} from "../db/schema";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import { type Applied, createLoanFlow, type LoanFlow } from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const UNBOUND = "entry does not match the relayer job it cites";
const AMOUNT = 1_000;

type Account = typeof fiatAccounts.$inferSelect;
type Job = typeof relayerJobs.$inferSelect;

describe.skipIf(skip)(
  "the ledger binds every entry to the job it cites",
  { timeout: 240_000 },
  () => {
    let chain: TestChain;
    let flow: LoanFlow;
    let a: Applied;
    let b: Applied;
    let borrowerA: Account;
    let borrowerB: Account;
    let escrowA: Account;
    let escrowB: Account;
    let koperasiA: Account;
    let koperasiB: Account;
    /** The real confirmed jobs the loans of A and B went through. */
    let burnA: Job;
    let burnB: Job;
    let disburseA: Job;
    let depositA: Job;
    let repayA: Job;
    let managerId: string;

    beforeAll(async () => {
      chain = await testChain();
      flow = await createLoanFlow(chain);
      ({ applied: a } = await flow.activeLoan("lb-a"));
      // Another koperasi, funded, with a borrower who has applied (and no loan).
      const setupB = await flow.provision("lb-b");
      await flow.deposit(setupB, 50_000_000, "lb-b");
      b = await flow.apply(setupB, "lb-b");
      // A pays an installment, so a confirmed repayment mint exists.
      const installment = fromUnits((await flow.loanOf(a)).weeklyInstallment);
      const paid = await flow.t.call(
        a.did,
        "POST",
        `/loans/${a.applicationId}/payments`,
        { amount: installment },
      );
      expect(paid.status).toBe(202);
      await flow.drainAll();

      const confirmed = await flow.t.admin
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.status, "confirmed"));
      const jobOf = (kind: string, where: (job: Job) => boolean): Job => {
        const row = confirmed.find((job) => job.kind === kind && where(job));
        if (!row) throw new Error(`no confirmed ${kind} job`);
        return row;
      };
      burnA = jobOf("burnFrom", (job) => job.applicationId === a.applicationId);
      // The burn of B's loan, as the chain would have it had B been paid out.
      burnB = await copyOf(burnA, {
        applicationId: b.applicationId,
        koperasiId: b.koperasiId,
      });
      disburseA = jobOf(
        "disburse",
        (job) => job.applicationId === a.applicationId,
      );
      depositA = jobOf(
        "mintToPool",
        (job) => job.applicationId === null && job.koperasiId === a.koperasiId,
      );
      repayA = jobOf(
        "mintToPool",
        (job) => job.applicationId === a.applicationId,
      );

      const accountsOf = async (applied: Applied) => {
        const [application] = await flow.t.admin
          .select()
          .from(applications)
          .where(eq(applications.id, applied.applicationId));
        if (!application) throw new Error("no application");
        await flow.t.db.execute(
          sql`insert into fiat_accounts (owner_kind, koperasi_id) values ('koperasi', ${applied.koperasiId}) on conflict do nothing`,
        );
        await flow.t.db.execute(
          sql`insert into fiat_accounts (owner_kind, borrower_id) values ('borrower', ${application.borrowerId}) on conflict do nothing`,
        );
        const rows = await flow.t.admin.select().from(fiatAccounts);
        const find = (kind: string, column: "borrowerId" | "koperasiId") => {
          const id =
            column === "borrowerId"
              ? application.borrowerId
              : applied.koperasiId;
          const row = rows.find(
            (account) => account.ownerKind === kind && account[column] === id,
          );
          if (!row) throw new Error(`no ${kind} account`);
          return row;
        };
        return {
          borrower: find("borrower", "borrowerId"),
          escrow: find("koperasi_escrow", "koperasiId"),
          koperasi: find("koperasi", "koperasiId"),
        };
      };
      const accountsA = await accountsOf(a);
      const accountsB = await accountsOf(b);
      borrowerA = accountsA.borrower;
      escrowA = accountsA.escrow;
      koperasiA = accountsA.koperasi;
      borrowerB = accountsB.borrower;
      escrowB = accountsB.escrow;
      koperasiB = accountsB.koperasi;
      // Enough in every account for a debit of the tests' amounts.
      expect(borrowerA.balance).toBeGreaterThan(AMOUNT * 10);
      expect(escrowA.balance).toBeGreaterThan(AMOUNT * 10);
      expect(escrowB.balance).toBeGreaterThan(AMOUNT * 10);

      const [manager] = await flow.t.admin
        .select({ id: users.id })
        .from(users)
        .where(eq(users.privyDid, a.managerDid));
      if (!manager) throw new Error("no manager");
      managerId = manager.id;
    });
    afterAll(async () => {
      await Promise.all([chain.stop(), flow.t.close()]);
    });

    /** A fresh confirmed copy of a real job: no ledger row cites it yet. */
    const copyOf = async (
      job: Job,
      change: Partial<typeof relayerJobs.$inferInsert> = {},
    ): Promise<Job> => {
      const { id: _id, createdAt: _createdAt, ...rest } = job;
      const [row] = await flow.t.admin
        .insert(relayerJobs)
        .values({
          ...rest,
          idempotencyKey: `copy:${randomUUID()}`,
          txHash: null,
          ...change,
        })
        .returning();
      if (!row) throw new Error("no job copy");
      return row;
    };
    const balanceOf = async (account: Account): Promise<number> => {
      const [row] = await flow.t.admin
        .select({ balance: fiatAccounts.balance })
        .from(fiatAccounts)
        .where(eq(fiatAccounts.id, account.id));
      if (!row) throw new Error("no account");
      return row.balance;
    };
    /**
     * An entry written as the application role does; the outcome is what the
     * database says. A job moves an account once, so a real job the account
     * already went through is cited by a fresh copy of it.
     */
    const post = async (
      account: Account,
      kind: (typeof fiatLedger.$inferInsert)["kind"],
      amount: number,
      cited: Job,
    ): Promise<string> => {
      const [used] = await flow.t.admin
        .select({ id: fiatLedger.id })
        .from(fiatLedger)
        .where(
          and(
            eq(fiatLedger.relayerJobId, cited.id),
            eq(fiatLedger.accountId, account.id),
          ),
        );
      const job = used ? await copyOf(cited) : cited;
      return flow.t.db
        .insert(fiatLedger)
        .values({
          accountId: account.id,
          kind,
          amount,
          balanceAfter: (await balanceOf(account)) + amount,
          relayerJobId: job.id,
          idempotencyKey: `entry:${randomUUID()}`,
        })
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
    };
    const repaymentOf = async (
      job: Job,
      applied: Applied,
      source: "va_manual" | "qris_split",
      amount = AMOUNT,
    ): Promise<void> => {
      await flow.t.admin.insert(repayments).values({
        applicationId: applied.applicationId,
        source,
        amount,
        paymentRef: `0x${randomBytes(32).toString("hex")}`,
        status: "settled",
        relayerJobId: job.id,
        simDay: source === "qris_split" ? 20_000 : null,
      });
    };

    it("takes a disbursement only from the burn of its own loan", async () => {
      // A mint, the loan's own disburse job, and another borrower's burn: none is its burn.
      for (const job of [depositA, repayA, disburseA, burnB]) {
        expect(await post(borrowerA, "disbursement", AMOUNT, job)).toContain(
          UNBOUND,
        );
      }
      // The escrow leg: the same, and the escrow of another koperasi.
      for (const [account, job] of [
        [escrowA, depositA],
        [escrowA, disburseA],
        [escrowA, burnB],
        [escrowB, burnA],
        [borrowerA, burnB],
      ] as const) {
        expect(
          await post(account, "disbursement_escrow", -AMOUNT, job),
        ).toContain(UNBOUND);
      }
      // A burn of the loan on an account of the other kind.
      expect(await post(escrowB, "disbursement", AMOUNT, burnA)).toContain(
        UNBOUND,
      );
    });

    it("takes a deposit only from the mint of a deposit of its own koperasi", async () => {
      // A burn, a repayment's mint, and the right mint on another koperasi's escrow.
      for (const [account, job] of [
        [escrowA, burnA],
        [escrowA, repayA],
        [escrowB, depositA],
      ] as const) {
        expect(await post(account, "koperasi_deposit", AMOUNT, job)).toContain(
          UNBOUND,
        );
      }
      // A mint that is not of kind Deposit, though a deposit points at it.
      const wrongKind = await copyOf(depositA, {
        args: (depositA.args as unknown[]).map((arg, i) => (i === 2 ? 1 : arg)),
      });
      await flow.t.admin.insert(fiatDeposits).values({
        koperasiId: a.koperasiId,
        amount: AMOUNT,
        ref: `ref:${randomUUID()}`,
        status: "settled",
        recordedBy: managerId,
        settleJobId: wrongKind.id,
      });
      expect(
        await post(escrowA, "koperasi_deposit", AMOUNT, wrongKind),
      ).toContain(UNBOUND);
      // The mint of a deposit of A credits A's escrow.
      const right = await copyOf(depositA);
      await flow.t.admin.insert(fiatDeposits).values({
        koperasiId: a.koperasiId,
        amount: AMOUNT,
        ref: `ref:${randomUUID()}`,
        status: "settled",
        recordedBy: managerId,
        settleJobId: right.id,
      });
      expect(await post(escrowB, "koperasi_deposit", AMOUNT, right)).toContain(
        UNBOUND,
      );
      expect(await post(escrowA, "koperasi_deposit", AMOUNT, right)).toBe(
        "accepted",
      );
    });

    it("takes a repayment only from the mint of a repayment of the same source, amount and parties", async () => {
      const va = await copyOf(repayA);
      await repaymentOf(va, a, "va_manual");
      // The borrower's leg: another amount, another borrower.
      expect(
        await post(borrowerA, "repayment_va", -(AMOUNT + 1), va),
      ).toContain(UNBOUND);
      expect(await post(borrowerB, "repayment_va", -AMOUNT, va)).toContain(
        UNBOUND,
      );
      // The escrow's leg: another amount, another koperasi.
      expect(await post(escrowA, "repayment_va", AMOUNT - 1, va)).toContain(
        UNBOUND,
      );
      expect(await post(escrowB, "repayment_va", AMOUNT, va)).toContain(
        UNBOUND,
      );
      // A manual payment is not a split.
      expect(await post(escrowA, "repayment_qris", AMOUNT, va)).toContain(
        UNBOUND,
      );
      // Not a mint of a repayment, whatever row names it.
      for (const job of [burnB, depositA]) {
        expect(await post(borrowerA, "repayment_va", -AMOUNT, job)).toContain(
          UNBOUND,
        );
      }
      const deposited = await copyOf(depositA);
      await repaymentOf(deposited, a, "va_manual");
      expect(
        await post(borrowerA, "repayment_va", -AMOUNT, deposited),
      ).toContain(UNBOUND);
      // A mint no repayment row names.
      const loose = await copyOf(repayA);
      expect(await post(borrowerA, "repayment_va", -AMOUNT, loose)).toContain(
        UNBOUND,
      );
      // Both legs of the right amount and parties stand.
      expect(await post(borrowerA, "repayment_va", -AMOUNT, va)).toBe(
        "accepted",
      );
      expect(await post(escrowA, "repayment_va", AMOUNT, va)).toBe("accepted");
    });

    it("takes a split only from the mint of a split of the koperasi it credits", async () => {
      const split = await copyOf(repayA);
      await repaymentOf(split, a, "qris_split");
      expect(
        await post(escrowA, "repayment_qris", AMOUNT + 1, split),
      ).toContain(UNBOUND);
      expect(await post(escrowB, "repayment_qris", AMOUNT, split)).toContain(
        UNBOUND,
      );
      expect(await post(escrowA, "repayment_va", AMOUNT, split)).toContain(
        UNBOUND,
      );
      expect(await post(escrowA, "repayment_qris", AMOUNT, burnA)).toContain(
        UNBOUND,
      );
      expect(await post(escrowA, "repayment_qris", AMOUNT, split)).toBe(
        "accepted",
      );
    });

    it("takes a withdrawal only from the burn of a withdrawal of its own koperasi and amount", async () => {
      const burn = await copyOf(burnA);
      await flow.t.admin.insert(withdrawals).values({
        koperasiId: a.koperasiId,
        amount: AMOUNT,
        payoutRef: `0x${randomBytes(32).toString("hex")}`,
        accountRef: "rek-lb",
        status: "paid",
        requestedBy: managerId,
        burnJobId: burn.id,
      });
      // The wrong amount, the other koperasi, a burn no withdrawal names, a mint.
      for (const [account, kind, amount, job] of [
        [koperasiA, "withdrawal", AMOUNT + 1, burn],
        [koperasiB, "withdrawal", AMOUNT, burn],
        [escrowA, "withdrawal_escrow", -(AMOUNT + 1), burn],
        [escrowB, "withdrawal_escrow", -AMOUNT, burn],
        [koperasiA, "withdrawal", AMOUNT, burnB],
        [escrowA, "withdrawal_escrow", -AMOUNT, burnA],
        [koperasiA, "withdrawal", AMOUNT, depositA],
        [escrowA, "withdrawal_escrow", -AMOUNT, repayA],
        // An account of the wrong kind.
        [borrowerA, "withdrawal", AMOUNT, burn],
        [koperasiA, "withdrawal_escrow", -AMOUNT, burn],
      ] as const) {
        expect(await post(account, kind, amount, job)).toContain(UNBOUND);
      }
      expect(await post(escrowA, "withdrawal_escrow", -AMOUNT, burn)).toBe(
        "accepted",
      );
      expect(await post(koperasiA, "withdrawal", AMOUNT, burn)).toBe(
        "accepted",
      );
    });

    it("refuses a kind it has no binding for", async () => {
      // The kind check is lifted for this one transaction, which is not kept.
      const balanceAfter = (await balanceOf(escrowA)) + AMOUNT;
      const job = await copyOf(depositA);
      const message = await flow.t.admin
        .transaction(async (tx) => {
          await tx.execute(
            sql`alter table fiat_ledger drop constraint fiat_ledger_kind_check`,
          );
          await tx.insert(fiatLedger).values({
            accountId: escrowA.id,
            kind: "mystery" as never,
            amount: AMOUNT,
            balanceAfter,
            relayerJobId: job.id,
            idempotencyKey: `entry:${randomUUID()}`,
          });
          throw new Error("accepted");
        })
        .catch((error: unknown) => errorChain(error));
      expect(message).toContain("has no job binding");
      const [stillThere] = rowsOf<{ n: string }>(
        await flow.t.admin.execute(
          sql`select count(*)::text as n from pg_constraint where conname = 'fiat_ledger_kind_check'`,
        ),
      );
      expect(stillThere?.n).toBe("1");
    });

    describe("a day's sales", () => {
      const sale = (applied: Applied, simDay: string): Promise<string> =>
        flow.t.db
          .insert(qrisSales)
          .values({
            applicationId: applied.applicationId,
            simDay,
            gross: 10_000,
            split: 0,
            income: 10_000,
          })
          .then(
            () => "accepted",
            (error: unknown) => errorChain(error),
          );
      const days = async (): Promise<{ today: string; tomorrow: string }> => {
        const [row] = rowsOf<{ today: string; tomorrow: string }>(
          await flow.t.admin.execute(sql`
            select ((now() at time zone 'utc')::date)::text as today,
                   ((now() at time zone 'utc')::date + 1)::text as tomorrow
          `),
        );
        if (!row) throw new Error("no date");
        return row;
      };

      it("refuses a day after the one the clock is on", async () => {
        const { tomorrow } = await days();
        expect(await sale(a, tomorrow)).toContain("after the simulated day");
        expect(await sale(a, "2099-01-01")).toContain(
          "after the simulated day",
        );
      });

      it("takes the clock's own day and any day before it", async () => {
        const { today } = await days();
        expect(await sale(a, today)).toBe("accepted");
        expect(await sale(a, "2020-01-01")).toBe("accepted");
      });

      const setStatus = (applied: Applied, status: string) =>
        flow.t.admin
          .update(applications)
          .set({ status })
          .where(eq(applications.id, applied.applicationId));

      it("refuses a loan that has not been paid out", async () => {
        for (const status of ["submitted", "under_review", "approved"]) {
          await setStatus(b, status);
          expect(await sale(b, "2020-01-01")).toContain(
            "loan that has been paid out",
          );
        }
      });

      it("takes the sales of a loan that has been paid out, whatever became of it", async () => {
        for (const [i, status] of [
          "active",
          "restructured",
          "defaulted",
          "written_off",
          "repaid",
        ].entries()) {
          await setStatus(b, status);
          expect(await sale(b, `2020-01-0${i + 1}`)).toBe("accepted");
        }
      });

      it("follows the simulated clock forward", async () => {
        // The offset only grows, so this is the last test that sets it.
        await flow.t.admin.execute(
          sql`update sim_clock set offset_ms = 3 * 86400000 where id = 1`,
        );
        const [row] = rowsOf<{
          today: string;
          later: string;
          day_after: string;
        }>(
          await flow.t.admin.execute(sql`
            select ((now() at time zone 'utc')::date)::text as today,
                   (((now() + offset_ms * interval '1 millisecond') at time zone 'utc')::date)::text as later,
                   (((now() + offset_ms * interval '1 millisecond') at time zone 'utc')::date + 1)::text as day_after
            from sim_clock
          `),
        );
        if (!row) throw new Error("no clock row");
        expect(row.later > row.today).toBe(true);
        expect(await sale(a, row.later)).toBe("accepted");
        expect(await sale(a, row.day_after)).toContain(
          "after the simulated day",
        );
      });
    });
  },
);
