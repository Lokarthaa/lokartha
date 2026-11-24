import { randomUUID } from "node:crypto";
import { toUnits } from "@lokartha/shared";
import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { rowsOf } from "../db/rows";
import {
  fiatAccounts,
  fiatLedger,
  koperasi,
  relayerJobs,
  repayments,
} from "../db/schema";
import { ApiError } from "../errors";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import {
  type Applied,
  createLoanFlow,
  DEFAULT_CASH,
  type LoanFlow,
} from "../test/loan-flow";
import { MockFiatBridge } from "./bridge";
import { assertLedgerConsistent, postEntry } from "./ledger";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const NO_MATCH = { status: 422, code: "NO_MATCHING_ONCHAIN_EVENT" };

describe.skipIf(skip)("MockFiatBridge", () => {
  let chain: TestChain;
  let flow: LoanFlow;
  let bridge: MockFiatBridge;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain);
    bridge = new MockFiatBridge(chain.deployments.mockIdrx);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  beforeEach(async () => {
    await flow.t.reset();
  });
  // Whatever a test did, every balance is still the sum of its ledger.
  afterEach(async () => {
    await assertLedgerConsistent(flow.t.db);
  });

  /** A fresh job like `job`: enqueued queued, then put where `job` is by the superuser. */
  async function copyJob(
    job: typeof relayerJobs.$inferSelect,
    change: Partial<typeof relayerJobs.$inferInsert> = {},
  ): Promise<typeof relayerJobs.$inferSelect> {
    const { id: _id, createdAt: _createdAt, ...columns } = job;
    const [queued] = await flow.t.admin
      .insert(relayerJobs)
      .values({
        ...columns,
        idempotencyKey: `copy:${randomUUID()}`,
        txHash: null,
        ...change,
        status: "queued",
      })
      .returning();
    if (!queued) throw new Error("no copy of the job");
    const [copy] = await flow.t.admin
      .update(relayerJobs)
      .set({ status: change.status ?? job.status })
      .where(eq(relayerJobs.id, queued.id))
      .returning();
    if (!copy) throw new Error("no copy of the job");
    return copy;
  }

  /** A loan paid out end to end: the jobs are real, confirmed and credited. */
  async function disbursed(slug: string): Promise<{
    applied: Applied;
    principal: number;
    burnJobId: string;
    /** A confirmed burn of the loan, no ledger row cites it yet: the tests' hand-written rows cite it. */
    otherJobId: string;
    ledgerId: string;
  }> {
    const { applied, principal } = await flow.approvedLoan(slug);
    const confirmed = await flow.t.call(
      applied.did,
      "POST",
      flow.appPath(applied, "/terms"),
      { agree: true, askedForOtherFees: false },
    );
    expect(confirmed.status).toBe(202);
    await flow.drainAll();
    const [burn] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "burnFrom"));
    const [ledger] = await flow.t.db
      .select()
      .from(fiatLedger)
      .where(eq(fiatLedger.kind, "disbursement"));
    if (!burn || !ledger) throw new Error("the loan was not paid out");
    // A confirmed copy of the burn that no ledger row cites.
    const other = await copyJob(burn);
    return {
      applied,
      principal,
      burnJobId: burn.id,
      otherJobId: other.id,
      ledgerId: ledger.id,
    };
  }

  const credit = (jobId: string) =>
    flow.t.db.transaction((tx) => bridge.creditOffRamp(tx, jobId));

  /** The borrowers' balances: the escrow's is asserted where it matters. */
  const balances = async (): Promise<number[]> =>
    (
      await flow.t.db
        .select()
        .from(fiatAccounts)
        .where(eq(fiatAccounts.ownerKind, "borrower"))
    ).map((row) => row.balance);

  /** Empties the ledger and every balance (the superuser harness: a replica fires none of the guards). */
  const wipeLedger = (): Promise<void> =>
    flow.t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`truncate table fiat_ledger`);
      await tx.update(fiatAccounts).set({ balance: 0 });
    });

  const borrowerAccount = async (): Promise<
    typeof fiatAccounts.$inferSelect
  > => {
    const [account] = await flow.t.db
      .select()
      .from(fiatAccounts)
      .where(eq(fiatAccounts.ownerKind, "borrower"));
    if (!account) throw new Error("no borrower account");
    return account;
  };

  /** Changes a job as the superuser, runs `check`, and puts the job back. */
  async function withJob(
    jobId: string,
    change: Partial<typeof relayerJobs.$inferInsert>,
    check: () => Promise<void>,
  ): Promise<void> {
    const [before] = await flow.t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    if (!before) throw new Error("no such job");
    await flow.t.admin
      .update(relayerJobs)
      .set(change)
      .where(eq(relayerJobs.id, jobId));
    try {
      await check();
    } finally {
      await flow.t.admin
        .update(relayerJobs)
        .set(before)
        .where(eq(relayerJobs.id, jobId));
    }
  }

  it("moves the principal from the escrow to the borrower, both legs citing the burn job", async () => {
    const { principal, burnJobId } = await disbursed("fb-credit");
    const rows = await flow.t.db.select().from(fiatLedger);
    expect(rows).toHaveLength(3);
    const credit = rows.find((row) => row.kind === "disbursement");
    const debit = rows.find((row) => row.kind === "disbursement_escrow");
    expect(credit).toMatchObject({
      amount: principal,
      balanceAfter: principal,
      relayerJobId: burnJobId,
    });
    expect(credit?.idempotencyKey).toMatch(
      /^disbursement:0x[0-9a-fA-F]{40}:0x/,
    );
    expect(debit).toMatchObject({
      amount: -principal,
      balanceAfter: DEFAULT_CASH - principal,
      relayerJobId: burnJobId,
    });
    expect(await balances()).toEqual([principal]);
    const [escrow] = await flow.t.db
      .select()
      .from(fiatAccounts)
      .where(eq(fiatAccounts.ownerKind, "koperasi_escrow"));
    expect(escrow?.balance).toBe(DEFAULT_CASH - principal);
  });

  it("does not credit twice: the second call returns the first row", async () => {
    const { principal, burnJobId, ledgerId } = await disbursed("fb-twice");
    const again = await credit(burnJobId);
    expect(again.id).toBe(ledgerId);
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(3);
    expect(await balances()).toEqual([principal]);
  });

  it("credits a confirmed job from its stored receipt, once", async () => {
    const { principal, burnJobId } = await disbursed("fb-stored");
    // As if the handler had never credited it (the superuser harness reset:
    // a replica fires none of the ledger's guards).
    await flow.t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`truncate table fiat_ledger`);
      await tx.update(fiatAccounts).set({ balance: 0 });
    });
    // The deposit that funded the escrow stays in the ledger.
    const [mint] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "mintToPool"));
    const [kop] = await flow.t.db.select({ id: koperasi.id }).from(koperasi);
    await flow.t.db.transaction((tx) =>
      postEntry(tx, {
        owner: { kind: "koperasi_escrow", koperasiId: kop?.id ?? "" },
        kind: "koperasi_deposit",
        amount: DEFAULT_CASH,
        relayerJobId: mint?.id ?? "",
        idempotencyKey: "restored-deposit",
      }),
    );
    const row = await credit(burnJobId);
    expect(row).toMatchObject({ amount: principal, balanceAfter: principal });
    await credit(burnJobId);
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(3);
    expect(await balances()).toEqual([principal]);
  });

  it("rejects a job that is not confirmed yet", async () => {
    const { burnJobId } = await disbursed("fb-queued");
    for (const status of ["queued", "sent", "reverted"]) {
      await withJob(burnJobId, { status }, async () => {
        await expect(credit(burnJobId)).rejects.toMatchObject(NO_MATCH);
      });
    }
  });

  it("rejects a job of another kind, even a confirmed one with events", async () => {
    const { burnJobId } = await disbursed("fb-kind");
    const others = await flow.t.db
      .select({ id: relayerJobs.id, kind: relayerJobs.kind })
      .from(relayerJobs)
      .where(eq(relayerJobs.status, "confirmed"));
    expect(others.map((job) => job.kind)).toEqual(
      expect.arrayContaining(["confirmTerms", "disburse", "approve"]),
    );
    for (const job of others.filter((item) => item.kind !== "burnFrom")) {
      await expect(credit(job.id)).rejects.toMatchObject(NO_MATCH);
    }
    await withJob(burnJobId, { kind: "disburse" }, async () => {
      await expect(credit(burnJobId)).rejects.toMatchObject(NO_MATCH);
    });
    await withJob(burnJobId, { functionName: "mintToPool" }, async () => {
      await expect(credit(burnJobId)).rejects.toMatchObject(NO_MATCH);
    });
    await expect(
      credit("00000000-0000-4000-8000-000000000000"),
    ).rejects.toMatchObject(NO_MATCH);
  });

  it("rejects a job whose amount, holder, pool or reference differ from the burn event", async () => {
    const { principal, burnJobId } = await disbursed("fb-args");
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, burnJobId));
    const args = job?.args as string[];
    const other = "0x00000000000000000000000000000000000000aa";
    const mutations: Record<string, string[]> = {
      amount: [
        args[0] ?? "",
        args[1] ?? "",
        (toUnits(principal) + 100n).toString(),
        args[3] ?? "",
      ],
      holder: [args[0] ?? "", other, args[2] ?? "", args[3] ?? ""],
      pool: [other, args[1] ?? "", args[2] ?? "", args[3] ?? ""],
      ref: [
        args[0] ?? "",
        args[1] ?? "",
        args[2] ?? "",
        `0x${"11".repeat(32)}`,
      ],
    };
    for (const [name, mutated] of Object.entries(mutations)) {
      await withJob(burnJobId, { args: mutated }, async () => {
        await expect(credit(burnJobId), name).rejects.toMatchObject(NO_MATCH);
      });
    }
  });

  it("rejects a receipt without the token's own burn event", async () => {
    const { burnJobId } = await disbursed("fb-receipt");
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, burnJobId));
    const receipt = job?.receipt as {
      logs: { address: string; eventName: string }[];
    };
    const other = "0x00000000000000000000000000000000000000aa";
    const receipts = {
      "no logs": { ...receipt, logs: [] },
      "only a transfer": {
        ...receipt,
        logs: receipt.logs.filter((log) => log.eventName === "Transfer"),
      },
      "another emitter": {
        ...receipt,
        logs: receipt.logs.map((log) => ({ ...log, address: other })),
      },
      reverted: { ...receipt, status: "reverted" },
      "no receipt": null,
    };
    for (const [name, mutated] of Object.entries(receipts)) {
      await withJob(burnJobId, { receipt: mutated }, async () => {
        await expect(credit(burnJobId), name).rejects.toMatchObject(NO_MATCH);
      });
    }
  });

  it("credits the burn only after the pool's own disbursement is confirmed", async () => {
    const { principal, burnJobId } = await disbursed("fb-disbursed");
    // As if the handler had never credited it.
    await flow.t.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`truncate table fiat_ledger`);
      await tx.update(fiatAccounts).set({ balance: 0 });
    });
    const [mint] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "mintToPool"));
    const [kop] = await flow.t.db.select({ id: koperasi.id }).from(koperasi);
    await flow.t.db.transaction((tx) =>
      postEntry(tx, {
        owner: { kind: "koperasi_escrow", koperasiId: kop?.id ?? "" },
        kind: "koperasi_deposit",
        amount: DEFAULT_CASH,
        relayerJobId: mint?.id ?? "",
        idempotencyKey: "restored-deposit",
      }),
    );
    const [disburse] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "disburse"));
    if (!disburse) throw new Error("no disburse job");
    const receipt = disburse.receipt as {
      logs: { address: string; eventName: string }[];
    };
    const cases: Record<string, Partial<typeof relayerJobs.$inferInsert>> = {
      "not confirmed": { status: "sent" },
      "reverted receipt": { receipt: { ...receipt, status: "reverted" } },
      "no event": {
        receipt: {
          ...receipt,
          logs: receipt.logs.filter((log) => log.eventName !== "LoanDisbursed"),
        },
      },
      "event of another emitter": {
        receipt: {
          ...receipt,
          logs: receipt.logs.map((log) => ({
            ...log,
            address: "0x00000000000000000000000000000000000000aa",
          })),
        },
      },
    };
    for (const [name, change] of Object.entries(cases)) {
      await withJob(disburse.id, change, async () => {
        await expect(credit(burnJobId), name).rejects.toMatchObject(NO_MATCH);
      });
    }
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(1);
    await expect(credit(burnJobId)).resolves.toMatchObject({
      amount: principal,
    });
  });

  it("answers with an ApiError the routes can show", async () => {
    await disbursed("fb-error");
    await expect(
      credit("00000000-0000-4000-8000-000000000000"),
    ).rejects.toBeInstanceOf(ApiError);
  });

  describe("the ledger", () => {
    it("cannot be updated or deleted, by the application or by anyone else", async () => {
      await disbursed("fb-ledger");
      const attempts = [
        flow.t.db.update(fiatLedger).set({ amount: 1 }),
        flow.t.db.delete(fiatLedger),
        flow.t.admin.update(fiatLedger).set({ amount: 1 }),
        flow.t.admin.delete(fiatLedger),
      ];
      for (const attempt of attempts) {
        const message = await attempt.then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
        expect(message).toMatch(/permission denied|append-only/);
      }
      // Even the owner of the table is stopped by the trigger.
      const owner = await flow.t.admin
        .update(fiatLedger)
        .set({ amount: 1 })
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
      expect(owner).toContain("fiat_ledger is append-only");
      const [row] = await flow.t.db.select().from(fiatLedger);
      expect(row?.amount).toBeGreaterThan(1);
    });

    it("cannot be truncated", async () => {
      await disbursed("fb-truncate");
      const message = await flow.t.admin
        .execute(sql`truncate table fiat_ledger`)
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
      expect(message).toContain("fiat_ledger is append-only");
      expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(3);
    });

    it("moves a balance only with a row that follows it", async () => {
      const { burnJobId, principal } = await disbursed("fb-balance");
      // The loan's own disbursement is written again, by hand, on an empty ledger.
      await wipeLedger();
      const account = await borrowerAccount();
      const row = (balanceAfter: number, key: string) =>
        flow.t.db.insert(fiatLedger).values({
          accountId: account.id,
          kind: "disbursement",
          amount: principal,
          balanceAfter,
          relayerJobId: burnJobId,
          idempotencyKey: key,
        });
      for (const balanceAfter of [principal + 1, principal - 1, 5]) {
        const message = await row(balanceAfter, `bad:${balanceAfter}`)
          .then(() => "accepted")
          .catch((error: unknown) => errorChain(error));
        expect(message).toContain("does not follow the account balance");
      }
      expect(await balances()).toEqual([0]);
      // One that follows is applied by the trigger.
      await row(principal, "good");
      expect(await balances()).toEqual([principal]);
      await wipeLedger();
    });

    it("applies to the real accounts even when the caller shadows them with a temp table", async () => {
      const { burnJobId, principal } = await disbursed("fb-shadow");
      await wipeLedger();
      const account = await borrowerAccount();
      await flow.t.db.transaction(async (tx) => {
        // The application role may create temp tables, and a temp table is
        // searched before the schema: the trigger must not look there.
        await tx.execute(
          sql`create temp table fiat_accounts (id uuid, balance bigint) on commit drop`,
        );
        await tx.execute(
          sql`insert into pg_temp.fiat_accounts values (${account.id}, ${account.balance})`,
        );
        await tx.execute(sql`
          insert into public.fiat_ledger
            (account_id, kind, amount, balance_after, relayer_job_id, idempotency_key)
          values (${account.id}, 'disbursement', ${principal}, ${account.balance + principal}, ${burnJobId}, 'shadow')
        `);
        const [shadow] = rowsOf<{ balance: string | number }>(
          await tx.execute(sql`select balance from pg_temp.fiat_accounts`),
        );
        expect(Number(shadow?.balance)).toBe(account.balance);
      });
      expect((await borrowerAccount()).balance).toBe(
        account.balance + principal,
      );
      await wipeLedger();
    });

    it("starts every account at zero", async () => {
      await disbursed("fb-empty");
      const [kop] = await flow.t.db.select({ id: koperasi.id }).from(koperasi);
      const values = {
        ownerKind: "koperasi",
        koperasiId: kop?.id ?? "",
        balance: 100,
      };
      const app = await flow.t.db
        .insert(fiatAccounts)
        .values(values)
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
      expect(app).toMatch(/permission denied/);
      // Not even the superuser, who is not stopped by grants.
      const owner = await flow.t.admin
        .insert(fiatAccounts)
        .values(values)
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
      expect(owner).toContain("a fiat account starts with a zero balance");
      expect(await flow.t.db.select().from(fiatAccounts)).toHaveLength(2);
    });

    it("cannot have an account's balance set by the application", async () => {
      await disbursed("fb-account");
      for (const attempt of [
        flow.t.db.update(fiatAccounts).set({ balance: 1 }),
        flow.t.db.update(fiatAccounts).set({ ownerKind: "koperasi" }),
        flow.t.db.delete(fiatAccounts),
      ]) {
        const message = await attempt.then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
        expect(message).toMatch(/permission denied/);
      }
    });

    it("refuses a debit below zero, in the service and in the database", async () => {
      const { applied, burnJobId } = await disbursed("fb-below");
      const account = await borrowerAccount();
      await expect(
        flow.t.db.transaction((tx) =>
          postEntry(tx, {
            owner: { kind: "borrower", borrowerId: account.borrowerId ?? "" },
            kind: "disbursement",
            amount: -(account.balance + 1),
            relayerJobId: burnJobId,
            idempotencyKey: "overdraw",
          }),
        ),
      ).rejects.toThrow("a fiat account balance cannot go below zero");
      // The trigger refuses it as well, whoever writes the row: a manual payment
      // of the loan, for more than the borrower holds, is the debit.
      const [burn] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, burnJobId));
      if (!burn) throw new Error("no burn");
      const amount = account.balance + 1;
      const mint = await copyJob(burn, {
        kind: "mintToPool",
        functionName: "mintToPool",
        args: [(burn.args as unknown[])[0], toUnits(amount).toString(), 1],
      });
      await flow.t.admin.insert(repayments).values({
        applicationId: applied.applicationId,
        source: "va_manual",
        amount,
        paymentRef: `0x${randomUUID().replaceAll("-", "").padEnd(64, "0")}`,
        status: "settled",
        relayerJobId: mint.id,
      });
      const message = await flow.t.db
        .insert(fiatLedger)
        .values({
          accountId: account.id,
          kind: "repayment_va",
          amount: -amount,
          balanceAfter: -1,
          relayerJobId: mint.id,
          idempotencyKey: "overdraw-raw",
        })
        .then(() => "accepted")
        .catch((error: unknown) => errorChain(error));
      expect(message).toContain("cannot go below zero");
      expect(await balances()).toEqual([account.balance]);
    });

    it("takes entries only for a confirmed job, one per account", async () => {
      const { burnJobId, otherJobId } = await disbursed("fb-confirmed");
      const account = await borrowerAccount();
      const entry = (relayerJobId: string, key: string) =>
        flow.t.db
          .insert(fiatLedger)
          .values({
            accountId: account.id,
            kind: "disbursement",
            amount: 5,
            balanceAfter: account.balance + 5,
            relayerJobId,
            idempotencyKey: key,
          })
          .then(() => "accepted")
          .catch((error: unknown) => errorChain(error));
      // The same job moves an account once.
      expect(await entry(burnJobId, "twice")).toContain(
        "fiat_ledger_job_account_key",
      );
      // A job the chain has not confirmed justifies nothing.
      for (const status of ["queued", "sent", "reverted", "failed"]) {
        await withJob(otherJobId, { status }, async () => {
          expect(await entry(otherJobId, `status:${status}`)).toContain(
            "must cite a confirmed relayer job",
          );
        });
      }
      expect(
        await entry("00000000-0000-4000-8000-000000000000", "none"),
      ).toMatch(/confirmed relayer job|foreign key/);
      expect(await balances()).toEqual([account.balance]);
    });

    it("balances the legs of every job to zero", async () => {
      const { burnJobId, principal } = await disbursed("fb-legs");
      const legs = await flow.t.db
        .select()
        .from(fiatLedger)
        .where(eq(fiatLedger.relayerJobId, burnJobId));
      expect(legs).toHaveLength(2);
      expect(legs.reduce((sum, leg) => sum + leg.amount, 0)).toBe(0);
      // A lone leg of a job is caught by the consistency check.
      await wipeLedger();
      const account = await borrowerAccount();
      await flow.t.db.insert(fiatLedger).values({
        accountId: account.id,
        kind: "disbursement",
        amount: principal,
        balanceAfter: account.balance + principal,
        relayerJobId: burnJobId,
        idempotencyKey: "lone-leg",
      });
      await expect(assertLedgerConsistent(flow.t.db)).rejects.toThrow(
        `do not sum to zero for jobs ${burnJobId}`,
      );
      await wipeLedger();
    });

    it("answers a key used for another entry with an error, never a silent return", async () => {
      const { principal, burnJobId } = await disbursed("fb-key");
      const account = await borrowerAccount();
      const [ledger] = await flow.t.db
        .select()
        .from(fiatLedger)
        .where(eq(fiatLedger.kind, "disbursement"));
      if (!account.borrowerId || !ledger) throw new Error("not paid out");
      const again = (amount: number, relayerJobId = burnJobId) =>
        flow.t.db.transaction((tx) =>
          postEntry(tx, {
            owner: { kind: "borrower", borrowerId: account.borrowerId ?? "" },
            kind: "disbursement",
            amount,
            relayerJobId,
            idempotencyKey: ledger.idempotencyKey,
          }),
        );
      expect((await again(principal)).id).toBe(ledger.id);
      await expect(again(principal + 1)).rejects.toThrow(
        "a ledger key was used for another entry",
      );
      const [other] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.kind, "disburse"));
      await expect(again(principal, other?.id)).rejects.toThrow(
        "a ledger key was used for another entry",
      );
      expect(await balances()).toEqual([principal]);
    });
  });
});
