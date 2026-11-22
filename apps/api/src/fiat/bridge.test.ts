import { toUnits } from "@lokartha/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fiatAccounts, fiatLedger, relayerJobs } from "../db/schema";
import { ApiError } from "../errors";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import { type Applied, createLoanFlow, type LoanFlow } from "../test/loan-flow";
import { MockFiatBridge } from "./bridge";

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

  /** A loan paid out end to end: the jobs are real, confirmed and credited. */
  async function disbursed(slug: string): Promise<{
    applied: Applied;
    principal: number;
    burnJobId: string;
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
    const [ledger] = await flow.t.db.select().from(fiatLedger);
    if (!burn || !ledger) throw new Error("the loan was not paid out");
    return { applied, principal, burnJobId: burn.id, ledgerId: ledger.id };
  }

  const credit = (jobId: string) =>
    flow.t.db.transaction((tx) => bridge.creditOffRamp(tx, jobId));

  const balances = async (): Promise<number[]> =>
    (await flow.t.db.select().from(fiatAccounts)).map((row) => row.balance);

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

  it("credits the borrower the principal the burn removed, citing the burn job", async () => {
    const { principal, burnJobId } = await disbursed("fb-credit");
    const [row] = await flow.t.db.select().from(fiatLedger);
    expect(row).toMatchObject({
      kind: "disbursement",
      amount: principal,
      balanceAfter: principal,
      relayerJobId: burnJobId,
    });
    expect(row?.idempotencyKey).toMatch(/^disbursement:0x[0-9a-fA-F]{40}:0x/);
    expect(await balances()).toEqual([principal]);
  });

  it("does not credit twice: the second call returns the first row", async () => {
    const { principal, burnJobId, ledgerId } = await disbursed("fb-twice");
    const again = await credit(burnJobId);
    expect(again.id).toBe(ledgerId);
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(1);
    expect(await balances()).toEqual([principal]);
  });

  it("credits a confirmed job from its stored receipt, once", async () => {
    const { principal, burnJobId } = await disbursed("fb-stored");
    // As if the handler had never credited it.
    await flow.t.admin.execute(sql`truncate table fiat_ledger`);
    await flow.t.admin.update(fiatAccounts).set({ balance: 0 });
    const row = await credit(burnJobId);
    expect(row).toMatchObject({ amount: principal, balanceAfter: principal });
    await credit(burnJobId);
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(1);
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

    it("lets the application change a balance and nothing else of an account", async () => {
      await disbursed("fb-account");
      const denied = await flow.t.db
        .update(fiatAccounts)
        .set({ ownerKind: "koperasi" })
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
      expect(denied).toMatch(/permission denied/);
      const deleted = await flow.t.db.delete(fiatAccounts).then(
        () => "accepted",
        (error: unknown) => errorChain(error),
      );
      expect(deleted).toMatch(/permission denied/);
    });
  });
});
