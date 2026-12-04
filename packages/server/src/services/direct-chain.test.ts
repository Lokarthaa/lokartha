import { GRADE_APR_BPS } from "@lokartha/shared";
import { asc, eq, like } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directIdentities,
  directLoans,
  relayerJobs,
  users,
} from "../db/schema";
import type { JobReceipt, JobRow } from "../relayer/jobs";
import { testConfig } from "../test/app";
import { type TestDb, testDb } from "../test/db";
import {
  type ChainLoan,
  chainDaysPastDue,
  chainInstallment,
  type DirectChain,
  directChainHandlers,
  directChainOf,
  mirrorOpened,
  mirrorPlan,
  mirrorRepaid,
  reconcileDirectChain,
  totalDueFits,
  units,
} from "./direct-chain";
import {
  acceptDirectOffer,
  cancelDirectLoan,
  fundDirectLoan,
  payDirectLoan,
} from "./direct-loans";
import { credit } from "./wallet";

const NOW_MS = Date.UTC(2026, 11, 4, 9);
const chain = directChainOf({
  ...testConfig,
  directOnchain: true,
}) as DirectChain;

describe("the on-chain amounts", () => {
  it("is off unless DIRECT_ONCHAIN is on", () => {
    expect(directChainOf(testConfig)).toBeUndefined();
    expect(chain.custody).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it("rounds the weekly installment up to whole Rupiah, like LoanMath", () => {
    const weekly = chainInstallment(units(5_000_000), 1_200, 4);
    expect(weekly % 100n).toBe(0n);
    // Float annuity: 5m at 12%/52 a week over 4 weeks is about 1.257.220.
    expect(Number(weekly) / 100).toBeGreaterThanOrEqual(1_257_220);
    expect(Number(weekly) / 100).toBeLessThan(1_257_230);
    expect(chainInstallment(units(3_000_000), 0, 3)).toBe(units(1_000_000));
  });

  it("fits every level 1 schedule under the contract's cap", () => {
    for (const aprBps of Object.values(GRADE_APR_BPS)) {
      for (let weeks = 2; weeks <= 12; weeks++) {
        for (const principal of [2_000_000, 7_350_000, 25_000_000]) {
          const plan = mirrorPlan({
            product: "cashflow",
            principal,
            aprBps,
            tenorDays: weeks * 7,
          });
          expect(plan.ok, `${principal} ${aprBps} ${weeks}`).toBe(true);
        }
      }
    }
  });

  it("refuses a total above the annuity or below the principal", () => {
    const principal = units(5_000_000);
    const cap = chainInstallment(principal, 1_200, 4) * 4n;
    expect(totalDueFits(principal, cap, 1_200, 4)).toBe(true);
    expect(totalDueFits(principal, cap + 100n, 1_200, 4)).toBe(false);
    expect(totalDueFits(principal, principal - 100n, 1_200, 4)).toBe(false);
    expect(
      mirrorPlan({
        product: "cashflow",
        principal: 5_000_000,
        aprBps: 1_200,
        tenorDays: 7,
      }),
    ).toEqual({ ok: false, reason: "TERM_OUT_OF_RANGE" });
    expect(
      mirrorPlan({
        product: "invoice",
        principal: 5_000_000,
        aprBps: 1_200,
        tenorDays: 28,
      }),
    ).toEqual({ ok: false, reason: "INVOICE_NOT_MIRRORED" });
  });

  it("counts days late the way the contract does", () => {
    const loan: ChainLoan = {
      status: 2,
      termWeeks: 4,
      principal: units(5_000_000),
      funded: units(5_000_000),
      startedAt: 1_000_000n,
      totalDue: units(4_000_000),
      repaid: 0n,
    };
    const firstDue = 1_000_000 + 7 * 86_400;
    expect(chainDaysPastDue(loan, firstDue)).toBe(0);
    expect(chainDaysPastDue(loan, firstDue + 91 * 86_400)).toBe(91);
    expect(chainDaysPastDue({ ...loan, repaid: loan.totalDue }, 9e9)).toBe(0);
  });
});

describe("mirroring level 1 loans", () => {
  let t: TestDb;
  let borrower: string;
  let lender: string;
  let loanId: string;

  beforeAll(async () => {
    t = await testDb();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.reset();
    const made = await t.admin
      .insert(users)
      .values([{ privyDid: "did:privy:b" }, { privyDid: "did:privy:l" }])
      .returning({ id: users.id });
    borrower = made[0]?.id ?? "";
    lender = made[1]?.id ?? "";
    await t.admin.insert(directIdentities).values([
      { userId: borrower, status: "verified" },
      { userId: lender, status: "verified" },
    ]);
    loanId = await scoredLoan({ principal: 5_000_000, tenorDays: 28 });
    await credit(t.admin, {
      userId: lender,
      kind: "topup",
      amount: 30_000_000,
    });
  });

  async function scoredLoan(input: {
    principal: number;
    tenorDays: number;
  }): Promise<string> {
    const [row] = await t.admin
      .insert(directLoans)
      .values({
        borrowerUserId: borrower,
        businessName: "Warung Bu Sari",
        purpose: "Tambah stok",
        requested: input.principal,
        principal: input.principal,
        aprBps: GRADE_APR_BPS.A,
        tenorDays: input.tenorDays,
        status: "verifying",
        incomeClaimId: `claim-${input.tenorDays}`,
        score: 88,
        grade: "A",
        rulesVersion: "test",
        verifiedAt: new Date(NOW_MS),
      })
      .returning({ id: directLoans.id });
    return row?.id ?? "";
  }

  const jobs = () =>
    t.admin
      .select()
      .from(relayerJobs)
      .where(like(relayerJobs.idempotencyKey, "direct:%"))
      .orderBy(asc(relayerJobs.createdAt));
  const loan = async () => {
    const [row] = await t.admin
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, loanId));
    if (!row) throw new Error("no loan");
    return row;
  };
  const accept = (withChain: DirectChain | null = chain) =>
    acceptDirectOffer(t.db, {
      loanId,
      userId: borrower,
      nowMs: NOW_MS,
      chain: withChain ?? undefined,
    });
  const fund = (amount: number, withChain: DirectChain | null = chain) =>
    fundDirectLoan(t.db, {
      loanId,
      userId: lender,
      amount,
      riskAccepted: true,
      nowMs: NOW_MS,
      chain: withChain ?? undefined,
    });
  const handlers = directChainHandlers(chain);
  const receipt = (
    eventNames: string[],
    id: string,
    address: Address = chain.book,
  ): JobReceipt => ({
    blockNumber: 1,
    status: "success",
    logs: eventNames.map((eventName) => ({
      address,
      eventName,
      args: { id },
    })),
  });
  async function confirm(
    key: string,
    handler: typeof handlers.created,
    events: string[],
  ): Promise<void> {
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.idempotencyKey, key));
    if (!job) throw new Error(`no job ${key}`);
    const { chainLoanId } = await loan();
    await t.db.transaction((tx) =>
      handler(tx, job as JobRow, receipt(events, chainLoanId ?? "")),
    );
    await t.admin
      .update(relayerJobs)
      .set({ status: "confirmed" })
      .where(eq(relayerJobs.id, job.id));
  }

  it("does nothing at all with the flag off", async () => {
    const view = await accept(null);
    expect(view.status).toBe("open");
    expect(view.chain).toBeNull();
    await fund(5_000_000, null);
    expect(await jobs()).toEqual([]);
    expect((await loan()).chainStatus).toBe("none");
  });

  it("attests and queues create once, with custody as the borrower", async () => {
    const view = await accept();
    expect(view.status).toBe("open");
    expect(view.chain).toMatchObject({ status: "opening" });
    const queued = await jobs();
    expect(queued.map((job) => job.idempotencyKey)).toEqual([
      `direct:${loanId}:record`,
      `direct:${loanId}:create`,
    ]);
    expect(queued.map((job) => job.sender)).toEqual(["relayer", "relayer"]);
    const row = await loan();
    const create = queued[1];
    expect(create?.args).toEqual([
      row.chainLoanId,
      chain.custody,
      "500000000",
      GRADE_APR_BPS.A,
      4,
      expect.any(String),
      row.chainAttestationId,
    ]);
    // The salt is kept encrypted; the commitment names no one.
    expect(row.chainSaltEnc).toBeTruthy();
    expect(JSON.stringify(queued[0]?.args)).not.toContain("Warung");

    // Asked again (a retried request): nothing new.
    await t.db.transaction((tx) => mirrorOpened(tx, chain, row, NOW_MS));
    expect(await jobs()).toHaveLength(2);
  });

  it("skips a loan the contract would refuse, and says why", async () => {
    await t.admin.delete(directLoans).where(eq(directLoans.id, loanId));
    loanId = await scoredLoan({ principal: 5_000_000, tenorDays: 7 });
    const view = await accept();
    expect(view.status).toBe("open");
    expect(view.chain).toMatchObject({ status: "skipped" });
    expect((await loan()).chainError).toBe("TERM_OUT_OF_RANGE");
    expect(await jobs()).toEqual([]);
  });

  it("never fails the user's action when queueing fails", async () => {
    const broken = { ...chain, registry: "0xnot-an-address" as Address };
    const view = await accept(broken);
    expect(view.status).toBe("open");
    const row = await loan();
    expect(row.chainStatus).toBe("none");
    expect(row.chainError).toMatch(/^open: /);
    expect(await jobs()).toEqual([]);
  });

  it("waits for create, then catches up on funding; later shares follow", async () => {
    await accept();
    await fund(1_000_000);
    // `create` is not confirmed yet: the bridge must not call fund.
    expect((await jobs()).map((job) => job.functionName)).toEqual([
      "record",
      "create",
    ]);
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    expect((await loan()).chainStatus).toBe("open");
    await fund(4_000_000);
    const bridge = (await jobs()).filter((job) => job.sender === "bridge");
    expect(
      bridge.map((job) => [job.functionName, job.idempotencyKey, job.args]),
    ).toEqual([
      ["approve", expect.stringMatching(/^direct:approve:/), expect.any(Array)],
      [
        "fund",
        `direct:${loanId}:fund:catchup`,
        [(await loan()).chainLoanId, "100000000"],
      ],
      [
        "fund",
        `direct:${loanId}:fund:1000000`,
        [(await loan()).chainLoanId, "400000000"],
      ],
    ]);
    await confirm(`direct:${loanId}:fund:1000000`, handlers.step, [
      "Funded",
      "Activated",
    ]);
    expect((await loan()).chainStatus).toBe("active");
  });

  it("repays only the scheduled part, once per payment, then claims", async () => {
    await accept();
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    const active = await fund(5_000_000);
    const [first] = active.installments;
    if (!first) throw new Error("no schedule");
    await credit(t.admin, {
      userId: borrower,
      kind: "topup",
      amount: 10_000_000,
    });
    const pay = (amount: number) =>
      payDirectLoan(t.db, {
        loanId,
        userId: borrower,
        amount,
        nowMs: NOW_MS,
        chain,
      });
    await pay(first.principal + first.interest);
    const repay = (await jobs()).filter((job) => job.functionName === "repay");
    expect(repay.map((job) => [job.idempotencyKey, job.args])).toEqual([
      [
        `direct:${loanId}:repay:0`,
        [
          (await loan()).chainLoanId,
          String(units(first.principal + first.interest)),
        ],
      ],
    ]);
    // The same payment mirrored twice (a retry) is still one job.
    await t.db.transaction((tx) =>
      mirrorRepaid(tx, chain, {
        loanId,
        toSchedule: first.principal + first.interest,
        paidBefore: 0,
        closed: false,
      }),
    );
    expect(
      (await jobs()).filter((job) => job.functionName === "repay"),
    ).toHaveLength(1);
    await pay(10_000_000);
    const names = (await jobs()).map((job) => job.functionName);
    expect(names.filter((name) => name === "repay")).toHaveLength(2);
    expect(names.slice(-2)).toEqual(["claim", "claimPlatform"]);
  });

  it("cancels on chain, and refunds custody only after the cancel lands", async () => {
    await accept();
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    await fund(1_000_000);
    await cancelDirectLoan(t.db, {
      loanId,
      userId: borrower,
      nowMs: NOW_MS,
      chain,
    });
    let names = (await jobs()).map((job) => job.functionName);
    expect(names).toContain("cancel");
    expect(names).not.toContain("refund");
    await confirm(`direct:${loanId}:cancel`, handlers.cancelled, ["Cancelled"]);
    names = (await jobs()).map((job) => job.functionName);
    expect(names.at(-1)).toBe("refund");
    expect((await loan()).chainStatus).toBe("cancelled");
  });

  it("refuses a receipt from another contract", async () => {
    await accept();
    const { chainLoanId } = await loan();
    await expect(
      t.db.transaction(async (tx) => {
        const [job] = await tx
          .select()
          .from(relayerJobs)
          .where(eq(relayerJobs.idempotencyKey, `direct:${loanId}:create`));
        await handlers.created(
          tx,
          job as JobRow,
          receipt(
            ["LoanCreated"],
            chainLoanId ?? "",
            "0x000000000000000000000000000000000000dEaD",
          ),
        );
      }),
    ).rejects.toThrow(/LoanCreated/);
    expect((await loan()).chainStatus).toBe("opening");
  });

  it("reconciles with the contract and queues what the database decided", async () => {
    await accept();
    const read: ChainLoan = {
      status: 1,
      termWeeks: 4,
      principal: units(5_000_000),
      funded: 0n,
      startedAt: 0n,
      totalDue: 0n,
      repaid: 0n,
    };
    const gateway = {
      loanOf: async (_book: Address, _id: Hex) => read,
    };
    let result = await reconcileDirectChain(t.db, chain, gateway, NOW_MS);
    expect(result).toEqual({ checked: 1, updated: 1 });
    expect((await loan()).chainStatus).toBe("open");

    // The database closed it on its own (the funding window ran out).
    await t.admin
      .update(directLoans)
      .set({ status: "cancelled" })
      .where(eq(directLoans.id, loanId));
    await reconcileDirectChain(t.db, chain, gateway, NOW_MS);
    expect((await jobs()).at(-1)?.functionName).toBe("cancel");

    // A reverted call is reported on the loan.
    await t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "FundingClosed" })
      .where(eq(relayerJobs.idempotencyKey, `direct:${loanId}:cancel`));
    result = await reconcileDirectChain(t.db, chain, gateway, NOW_MS);
    expect((await loan()).chainError).toBe("cancel: FundingClosed");
  });

  it("marks default on chain only once the contract would accept it", async () => {
    await accept();
    await t.admin
      .update(directLoans)
      .set({ status: "defaulted", chainStatus: "active" })
      .where(eq(directLoans.id, loanId));
    const nowS = Math.floor(NOW_MS / 1000);
    const late = (days: number): ChainLoan => ({
      status: 2,
      termWeeks: 4,
      principal: units(5_000_000),
      funded: units(5_000_000),
      startedAt: BigInt(nowS - (days + 7) * 86_400),
      totalDue: units(5_100_000),
      repaid: 0n,
    });
    await reconcileDirectChain(
      t.db,
      chain,
      { loanOf: async () => late(60) },
      NOW_MS,
    );
    expect(
      (await jobs()).some((job) => job.functionName === "markDefault"),
    ).toBe(false);
    await reconcileDirectChain(
      t.db,
      chain,
      { loanOf: async () => late(95) },
      NOW_MS,
    );
    expect(
      (await jobs()).filter((job) => job.functionName === "markDefault"),
    ).toHaveLength(1);
  });
});
