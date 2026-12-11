/**
 * Loans with the saldo on chain (SALDO_ONCHAIN): the borrower on the book is
 * their saldo wallet, a loan the book cannot hold is refused, saldo-wallet
 * lenders get returns and refunds into those wallets, a payment counts once
 * the borrower's signed transfer is mined, and ledger credits after the
 * cutover are sent on from custody.
 */
import { asc, eq, like, or } from "drizzle-orm";
import { getAddress } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directContributions,
  directIdentities,
  directInstallments,
  directLoans,
  relayerJobs,
  users,
  walletEntries,
  walletTransfers,
} from "../db/schema";
import type { JobReceipt, JobRow } from "../relayer/jobs";
import { testConfig } from "../test/app";
import { type TestDb, testDb } from "../test/db";
import {
  type DirectChain,
  directChainHandlers,
  directChainOf,
} from "./direct-chain";
import {
  acceptDirectOffer,
  cancelDirectLoan,
  fundDirectLoan,
  requestDirectLoan,
} from "./direct-loans";
import { cutoverKey, queueCutoverMints } from "./saldo-cutover";
import { queueLedgerForwards } from "./saldo-forward";
import { relayCustodyFunding, saldoFundedHandler } from "./saldo-fund";
import { relayRepayment, saldoRepaidHandler } from "./saldo-repay";
import { credit } from "./wallet";

const NOW_MS = Date.UTC(2026, 11, 4, 9);
/** The yearly rate the lender of these tests names. */
const RATE = 900;
const chain = {
  ...(directChainOf({ ...testConfig, directOnchain: true }) as DirectChain),
  saldoOnchain: true,
};
const BORROWER_WALLET = getAddress(
  "0x1000000000000000000000000000000000000001",
);
const LENDER_WALLET = getAddress("0x2000000000000000000000000000000000000002");
const handlers = directChainHandlers(chain);
const repaid = saldoRepaidHandler(chain, { nowMs: () => NOW_MS });
const authorization = {
  validAfter: Math.floor(NOW_MS / 1000) - 60,
  validBefore: Math.floor(NOW_MS / 1000) + 600,
  nonce: `0x${"07".repeat(32)}` as const,
  signature: `0x${"11".repeat(65)}` as const,
};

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
    .values([
      { privyDid: "did:privy:b", saldoAddress: BORROWER_WALLET },
      { privyDid: "did:privy:l", saldoAddress: LENDER_WALLET },
    ])
    .returning({ id: users.id });
  borrower = made[0]?.id ?? "";
  lender = made[1]?.id ?? "";
  await t.admin.insert(directIdentities).values([
    { userId: borrower, status: "verified" },
    { userId: lender, status: "verified" },
  ]);
  loanId = await scoredLoan(4);
});

async function scoredLoan(months: number): Promise<string> {
  const [row] = await t.admin
    .insert(directLoans)
    .values({
      borrowerUserId: borrower,
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok",
      requested: 5_000_000,
      principal: 5_000_000,
      // No rate: the first lender names it.
      aprBps: null,
      tenorDays: months * 30,
      installmentDays: 30,
      status: "verifying",
      incomeClaimId: `claim-${months}`,
      score: 88,
      grade: "A",
      rulesVersion: "test",
      verifiedAt: new Date(NOW_MS),
    })
    .returning({ id: directLoans.id });
  return row?.id ?? "";
}

const loan = async () => {
  const [row] = await t.admin
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!row) throw new Error("no loan");
  return row;
};
const jobs = () =>
  t.admin
    .select()
    .from(relayerJobs)
    .where(
      or(
        like(relayerJobs.idempotencyKey, "direct:%"),
        like(relayerJobs.idempotencyKey, "saldo%"),
      ),
    )
    .orderBy(asc(relayerJobs.createdAt));
const accept = () =>
  acceptDirectOffer(t.db, { loanId, userId: borrower, nowMs: NOW_MS, chain });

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
  const receipt: JobReceipt = {
    blockNumber: 1,
    status: "success",
    logs: events.map((eventName) => ({
      address: chain.book,
      eventName,
      args: { id: chainLoanId ?? "" },
    })),
  };
  await t.db.transaction((tx) => handler(tx, job as JobRow, receipt));
  await t.admin
    .update(relayerJobs)
    .set({ status: "confirmed" })
    .where(eq(relayerJobs.id, job.id));
}

/** A loan on the book, funded in full by the lender's saldo wallet. */
async function activeFromSaldoWallet() {
  await accept();
  await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
  await credit(t.admin, { userId: lender, kind: "topup", amount: 5_000_000 });
  // Funded the old way for its schedule, then made the saldo wallet's share.
  await fundDirectLoan(t.db, {
    loanId,
    userId: lender,
    amount: 5_000_000,
    aprBps: RATE,
    riskAccepted: true,
    nowMs: NOW_MS,
  });
  await t.admin
    .update(directContributions)
    .set({
      source: "wallet",
      walletAddress: LENDER_WALLET,
      txHash: `0x${"aa".repeat(32)}`,
    })
    .where(eq(directContributions.loanId, loanId));
}

/** Mines the borrower's signed transfer of `rupiah` to custody. */
async function mineRepayment(jobId: string, rupiah: number) {
  const [job] = await t.admin
    .select()
    .from(relayerJobs)
    .where(eq(relayerJobs.id, jobId));
  if (!job) throw new Error("no job");
  await t.db.transaction((tx) =>
    repaid(tx, job as JobRow, {
      blockNumber: 1,
      status: "success",
      logs: [
        {
          address: chain.idrx,
          eventName: "Transfer",
          args: {
            from: BORROWER_WALLET,
            to: chain.custody,
            value: String(BigInt(rupiah) * 100n),
          },
        },
      ],
    }),
  );
}

describe("opening a loan", () => {
  it("names the borrower's saldo wallet on the book", async () => {
    await accept();
    const create = (await jobs()).find((job) => job.functionName === "create");
    expect(((create?.args ?? []) as unknown[])[1]).toBe(BORROWER_WALLET);
  });

  it("refuses a loan the book cannot hold, instead of leaving it off chain", async () => {
    await t.admin.delete(directLoans).where(eq(directLoans.id, loanId));
    loanId = await scoredLoan(2);
    await expect(accept()).rejects.toMatchObject({
      code: "LOAN_NOT_ONCHAIN_FIT",
    });
    expect((await loan()).status).toBe("verifying");
  });

  it("refuses a request outside the book's limits up front", async () => {
    await t.admin.delete(directLoans).where(eq(directLoans.id, loanId));
    await expect(
      requestDirectLoan(t.db, {
        userId: borrower,
        businessName: "Warung",
        purpose: "Stok",
        // Below what the book takes: the contract would refuse it.
        amount: 1_500_000,
        termMonths: 6,
        nowMs: NOW_MS,
        onchainOnly: true,
      }),
    ).rejects.toMatchObject({ code: "LOAN_NOT_ONCHAIN_FIT" });
  });

  it("needs the borrower's saldo wallet", async () => {
    await t.admin
      .update(users)
      .set({ saldoAddress: null })
      .where(eq(users.id, borrower));
    await expect(accept()).rejects.toMatchObject({
      code: "SALDO_WALLET_NOT_BOUND",
    });
  });
});

describe("paying from the saldo wallet", () => {
  it("counts the payment once the transfer is mined, then repays and claims for the lender", async () => {
    await activeFromSaldoWallet();
    const [first] = await t.admin
      .select()
      .from(directInstallments)
      .where(eq(directInstallments.loanId, loanId))
      .orderBy(asc(directInstallments.seq));
    if (!first) throw new Error("no schedule");
    const due = first.principal + first.interest;
    const { jobId } = await relayRepayment(
      t.db,
      { token: chain.idrx, custody: chain.custody },
      { loanId, userId: borrower, amount: due, authorization, nowMs: NOW_MS },
    );
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "saldoRepay",
      functionName: "transferWithAuthorization",
    });
    expect(((job?.args ?? []) as unknown[]).slice(0, 2)).toEqual([
      BORROWER_WALLET,
      chain.custody,
    ]);
    // Nothing counts before it is mined.
    expect((await jobs()).map((row) => row.functionName)).not.toContain(
      "repay",
    );

    await mineRepayment(jobId, due);
    const [paid] = await t.admin
      .select()
      .from(directInstallments)
      .where(eq(directInstallments.id, first.id));
    expect(paid?.paid).toBe(due);
    const after = (await jobs()).filter((row) => row.sender === "bridge");
    const names = after.map((row) => row.functionName);
    expect(names.indexOf("claimFor")).toBeGreaterThan(names.indexOf("repay"));
    const claim = after.find((row) => row.functionName === "claimFor");
    expect(claim?.args).toEqual([(await loan()).chainLoanId, LENDER_WALLET]);
  });

  it("sends back from custody what was paid above what the loan owed", async () => {
    await activeFromSaldoWallet();
    const { jobId } = await relayRepayment(
      t.db,
      { token: chain.idrx, custody: chain.custody },
      {
        loanId,
        userId: borrower,
        amount: 9_000_000,
        authorization,
        nowMs: NOW_MS,
      },
    );
    await mineRepayment(jobId, 9_000_000);
    expect((await loan()).status).toBe("repaid");
    const [back] = await t.admin
      .select()
      .from(relayerJobs)
      .where(like(relayerJobs.idempotencyKey, "saldo-overpay:%"));
    expect(back?.functionName).toBe("transfer");
    expect(((back?.args ?? []) as unknown[])[0]).toBe(BORROWER_WALLET);
    expect(
      BigInt(String(((back?.args ?? []) as unknown[])[1])),
    ).toBeGreaterThan(0n);
  });
});

describe("a cancelled request", () => {
  it("refunds the saldo wallet's share into it once the cancel lands", async () => {
    await accept();
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    await t.admin.insert(directContributions).values({
      loanId,
      lenderUserId: lender,
      amount: 1_000_000,
      source: "wallet",
      walletAddress: LENDER_WALLET,
      txHash: `0x${"bb".repeat(32)}`,
    });
    await cancelDirectLoan(t.db, {
      loanId,
      userId: borrower,
      nowMs: NOW_MS,
      chain,
    });
    await confirm(`direct:${loanId}:cancel`, handlers.cancelled, ["Cancelled"]);
    const refund = (await jobs()).find(
      (row) => row.functionName === "refundFor",
    );
    expect(refund?.args).toEqual([(await loan()).chainLoanId, LENDER_WALLET]);
    expect(refund?.sender).toBe("bridge");
  });
});

describe("ledger credits after the cutover", () => {
  const SINCE = new Date("2026-12-01T00:00:00Z");
  const after = new Date("2026-12-02T00:00:00Z");

  it("sends on what still sits with custody, and only that", async () => {
    await accept(); // its `create` names the borrower's saldo wallet
    const entry = async (
      values: Partial<typeof walletEntries.$inferInsert>,
    ) => {
      const [row] = await t.admin
        .insert(walletEntries)
        .values({
          userId: lender,
          kind: "return",
          amount: 10_000,
          createdAt: after,
          ...values,
        })
        .returning({ id: walletEntries.id });
      return row?.id ?? "";
    };
    const signedTransfer = async (referenceId: string) => {
      const [row] = await t.admin
        .insert(walletTransfers)
        .values({
          userId: lender,
          kind: "withdraw",
          amount: 20_000,
          status: "failed",
          referenceId,
        })
        .returning({ id: walletTransfers.id });
      return row?.id ?? "";
    };
    const returned = await entry({});
    const old = await entry({ createdAt: new Date("2026-11-01T00:00:00Z") });
    const signedBack = await entry({
      kind: "reversal",
      transferId: await signedTransfer("wr-1"),
    });
    const xenditBack = await entry({
      kind: "reversal",
      transferId: await signedTransfer("wt-1"),
    });
    const ownWallet = await entry({
      userId: borrower,
      kind: "disburse",
      amount: 5_000_000,
      loanId,
    });

    await queueLedgerForwards(t.db, chain, SINCE);
    const sent = await t.admin
      .select()
      .from(relayerJobs)
      .where(like(relayerJobs.idempotencyKey, "saldo-entry:%"));
    expect(sent.map((row) => row.idempotencyKey).sort()).toEqual(
      [`saldo-entry:${returned}`, `saldo-entry:${xenditBack}`].sort(),
    );
    expect(sent[0]?.args).toEqual([LENDER_WALLET, expect.any(String)]);
    expect(sent.map((row) => row.sender)).toEqual(["bridge", "bridge"]);
    for (const skipped of [old, signedBack, ownWallet]) {
      expect(
        sent.some((row) => row.idempotencyKey === `saldo-entry:${skipped}`),
      ).toBe(false);
    }
    // Once is enough.
    expect(await queueLedgerForwards(t.db, chain, SINCE)).toBe(0);
  });
});

describe("the cutover", () => {
  const SINCE = new Date("2026-12-01T00:00:00Z");
  const before = new Date("2026-11-20T00:00:00Z");
  const after = new Date("2026-12-02T00:00:00Z");

  it("forwards a top-up asked for before the cutover and paid after it", async () => {
    const topup = async (referenceId: string, createdAt: Date) => {
      const [transfer] = await t.admin
        .insert(walletTransfers)
        .values({
          userId: lender,
          kind: "topup",
          amount: 50_000,
          status: "succeeded",
          referenceId,
          createdAt,
        })
        .returning({ id: walletTransfers.id });
      const [row] = await t.admin
        .insert(walletEntries)
        .values({
          userId: lender,
          kind: "topup",
          amount: 50_000,
          transferId: transfer?.id,
          createdAt: after,
        })
        .returning({ id: walletEntries.id });
      return row?.id ?? "";
    };
    const late = await topup("wt-late", before);
    await topup("wt-new", after); // minted to the saldo wallet already
    await topup("wt-repay-old", before); // pays through custody
    await queueLedgerForwards(t.db, chain, SINCE);
    const sent = await t.admin
      .select()
      .from(relayerJobs)
      .where(like(relayerJobs.idempotencyKey, "saldo-entry:%"));
    expect(sent.map((row) => row.idempotencyKey)).toEqual([
      `saldo-entry:${late}`,
    ]);
    expect(sent[0]?.args).toEqual([LENDER_WALLET, "5000000"]);
  });

  it("mints each account's saldo at the cutover into its wallet, once", async () => {
    await t.admin.insert(walletEntries).values([
      { userId: lender, kind: "topup", amount: 300_000, createdAt: before },
      { userId: lender, kind: "withdraw", amount: -100_000, createdAt: before },
      // After the cutover: reaches the wallet on its own.
      { userId: lender, kind: "return", amount: 70_000, createdAt: after },
      // Nothing left at the cutover: nothing to mint.
      { userId: borrower, kind: "topup", amount: 20_000, createdAt: before },
      {
        userId: borrower,
        kind: "withdraw",
        amount: -20_000,
        createdAt: before,
      },
    ]);
    // Not before the cutover time.
    expect(
      await queueCutoverMints(t.db, chain, SINCE, SINCE.getTime() - 1),
    ).toBe(0);
    expect(await queueCutoverMints(t.db, chain, SINCE, NOW_MS)).toBe(1);
    const [mint] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.idempotencyKey, cutoverKey(lender)));
    expect(mint).toMatchObject({
      sender: "bridge",
      functionName: "mintToWallet",
    });
    expect(((mint?.args ?? []) as unknown[]).slice(0, 2)).toEqual([
      LENDER_WALLET,
      "20000000",
    ]);
    expect(await queueCutoverMints(t.db, chain, SINCE, NOW_MS)).toBe(0);
  });

  it("waits for an account to have its saldo wallet", async () => {
    await t.admin
      .update(users)
      .set({ saldoAddress: null })
      .where(eq(users.id, lender));
    await t.admin.insert(walletEntries).values({
      userId: lender,
      kind: "topup",
      amount: 10_000,
      createdAt: before,
    });
    expect(await queueCutoverMints(t.db, chain, SINCE, NOW_MS)).toBe(0);
    await t.admin
      .update(users)
      .set({ saldoAddress: LENDER_WALLET })
      .where(eq(users.id, lender));
    expect(await queueCutoverMints(t.db, chain, SINCE, NOW_MS)).toBe(1);
  });
});

describe("funding a request off the book from the saldo wallet", () => {
  const funded = saldoFundedHandler(chain, { nowMs: () => NOW_MS });

  /** A request opened before the cutover: open, but not on the book. */
  async function legacyOpen() {
    await t.admin
      .update(directLoans)
      .set({
        status: "open",
        acceptedAt: new Date(NOW_MS),
        listedAt: new Date(NOW_MS),
      })
      .where(eq(directLoans.id, loanId));
  }
  async function send(rupiah: number, nonce: `0x${string}`) {
    const { jobId } = await relayCustodyFunding(
      t.db,
      { token: chain.idrx, custody: chain.custody },
      {
        loanId,
        userId: lender,
        amount: rupiah,
        aprBps: RATE,
        riskAccepted: true,
        authorization: { ...authorization, nonce },
        nowMs: NOW_MS,
      },
    );
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    if (!job) throw new Error("no job");
    await t.db.transaction((tx) =>
      funded(tx, job as JobRow, {
        blockNumber: 1,
        status: "success",
        logs: [
          {
            address: chain.idrx,
            eventName: "Transfer",
            args: {
              from: LENDER_WALLET,
              to: chain.custody,
              value: String(BigInt(rupiah) * 100n),
            },
          },
        ],
      }),
    );
    return job;
  }

  it("records the share once the transfer to custody is mined", async () => {
    await legacyOpen();
    const job = await send(1_000_000, `0x${"01".repeat(32)}`);
    expect(job).toMatchObject({
      kind: "saldoFund",
      functionName: "transferWithAuthorization",
    });
    expect(((job.args ?? []) as unknown[]).slice(0, 2)).toEqual([
      LENDER_WALLET,
      chain.custody,
    ]);
    const shares = await t.admin
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(
      shares.map((row) => [row.lenderUserId, row.amount, row.chainJobKey]),
    ).toEqual([[lender, 1_000_000, job.idempotencyKey]]);
  });

  it("sends the money back when the request closed meanwhile", async () => {
    await legacyOpen();
    const { jobId } = await relayCustodyFunding(
      t.db,
      { token: chain.idrx, custody: chain.custody },
      {
        loanId,
        userId: lender,
        amount: 1_000_000,
        aprBps: RATE,
        riskAccepted: true,
        authorization: { ...authorization, nonce: `0x${"02".repeat(32)}` },
        nowMs: NOW_MS,
      },
    );
    // Closed while the transfer was on its way.
    await t.admin
      .update(directLoans)
      .set({ status: "cancelled" })
      .where(eq(directLoans.id, loanId));
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    await t.db.transaction((tx) =>
      funded(tx, job as JobRow, {
        blockNumber: 1,
        status: "success",
        logs: [
          {
            address: chain.idrx,
            eventName: "Transfer",
            args: {
              from: LENDER_WALLET,
              to: chain.custody,
              value: "100000000",
            },
          },
        ],
      }),
    );
    expect(
      await t.admin
        .select()
        .from(directContributions)
        .where(eq(directContributions.loanId, loanId)),
    ).toEqual([]);
    const [back] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.idempotencyKey, `saldo-fund-back:${jobId}`));
    expect(back?.args).toEqual([LENDER_WALLET, "100000000"]);
  });

  it("refuses a request that is on the book", async () => {
    await accept();
    await expect(send(1_000_000, `0x${"04".repeat(32)}`)).rejects.toMatchObject(
      { code: "LOAN_ON_CHAIN" },
    );
  });

  describe("the rate the lender signed off on", () => {
    const sendAt = (aprBps: number | undefined, nonce: `0x${string}`) =>
      relayCustodyFunding(
        t.db,
        { token: chain.idrx, custody: chain.custody },
        {
          loanId,
          userId: lender,
          amount: 1_000_000,
          ...(aprBps === undefined ? {} : { aprBps }),
          riskAccepted: true,
          authorization: { ...authorization, nonce },
          nowMs: NOW_MS,
        },
      );
    const mine = (value: string) => ({
      blockNumber: 1,
      status: "success" as const,
      logs: [
        {
          address: chain.idrx,
          eventName: "Transfer",
          args: { from: LENDER_WALLET, to: chain.custody, value },
        },
      ],
    });

    it("carries it to the handler, which fixes the loan's rate with the share", async () => {
      await legacyOpen();
      const { jobId } = await sendAt(1_050, `0x${"05".repeat(32)}`);
      const [job] = await t.admin
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, jobId));
      expect(job?.idempotencyKey).toMatch(/:r1050:/);
      expect((await loan()).aprBps).toBeNull();
      await t.db.transaction((tx) =>
        funded(tx, job as JobRow, mine("100000000")),
      );
      expect((await loan()).aprBps).toBe(1_050);
      expect(
        await t.admin
          .select()
          .from(directContributions)
          .where(eq(directContributions.loanId, loanId)),
      ).toHaveLength(1);
    });

    it("sends the money back when another lender fixed a different rate meanwhile", async () => {
      await legacyOpen();
      const { jobId } = await sendAt(1_050, `0x${"06".repeat(32)}`);
      await t.admin
        .update(directLoans)
        .set({ aprBps: 900 })
        .where(eq(directLoans.id, loanId));
      const [job] = await t.admin
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, jobId));
      await t.db.transaction((tx) =>
        funded(tx, job as JobRow, mine("100000000")),
      );
      expect(
        await t.admin
          .select()
          .from(directContributions)
          .where(eq(directContributions.loanId, loanId)),
      ).toEqual([]);
      expect((await loan()).aprBps).toBe(900);
      const [back] = await t.admin
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.idempotencyKey, `saldo-fund-back:${jobId}`));
      expect(back?.args).toEqual([LENDER_WALLET, "100000000"]);
    });

    it("refuses a rate before anything is signed or sent", async () => {
      await legacyOpen();
      for (const aprBps of [700, 1_201, 900.5, undefined]) {
        await expect(
          sendAt(aprBps, `0x${"08".repeat(32)}`),
        ).rejects.toMatchObject({ status: 422, code: "RATE_OUT_OF_RANGE" });
      }
      await t.admin
        .update(directLoans)
        .set({ aprBps: 900 })
        .where(eq(directLoans.id, loanId));
      await expect(sendAt(1_000, `0x${"09".repeat(32)}`)).rejects.toMatchObject(
        { status: 409, code: "RATE_MISMATCH" },
      );
      expect(
        await t.admin
          .select()
          .from(relayerJobs)
          .where(like(relayerJobs.idempotencyKey, "wallet:%")),
      ).toEqual([]);
    });
  });
});
