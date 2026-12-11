import { GRADE_APR_BPS } from "@lokartha/shared";
import { asc, eq, like, or } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directBookTokens,
  directContributions,
  directIdentities,
  directInvoices,
  directLoans,
  relayerJobs,
  users,
} from "../db/schema";
import type { JobReceipt, JobRow } from "../relayer/jobs";
import { testConfig } from "../test/app";
import { type TestDb, testDb } from "../test/db";
import {
  type ChainInvoice,
  type ChainLoan,
  chainDaysPastDue,
  type DirectChain,
  directChainHandlers,
  directChainOf,
  invoiceCeilingDue,
  invoicePlan,
  mirrorOpened,
  mirrorPlan,
  mirrorRepaid,
  reconcileDirectChain,
  reverseRefusedCustodyShares,
  units,
} from "./direct-chain";
import {
  acceptDirectOffer,
  cancelDirectLoan,
  checkDirectFunding,
  directOverview,
  fundDirectLoan,
  payDirectLoan,
} from "./direct-loans";
import { credit, walletBalance } from "./wallet";

const NOW_MS = Date.UTC(2026, 11, 4, 9);
/** The yearly rate the lenders of these tests name. */
const RATE = 900;
const chain = directChainOf({
  ...testConfig,
  directOnchain: true,
}) as DirectChain;

describe("the on-chain amounts", () => {
  it("is off unless DIRECT_ONCHAIN is on", () => {
    expect(directChainOf(testConfig)).toBeUndefined();
    expect(chain.custody).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it("opens every level 1 request of 3 to 36 months on the book, with no rate", () => {
    for (let months = 3; months <= 36; months++) {
      for (const principal of [2_000_000, 7_350_000, 25_000_000]) {
        expect(
          mirrorPlan({
            product: "cashflow",
            principal,
            tenorDays: months * 30,
            installmentDays: 30,
          }),
          `${principal} ${months}`,
        ).toEqual({
          ok: true,
          principal: units(principal),
          termMonths: months,
        });
      }
    }
  });

  it("refuses what the contract would refuse, and says why", () => {
    const loan = {
      product: "cashflow",
      principal: 5_000_000,
      tenorDays: 120,
      installmentDays: 30,
    };
    expect(mirrorPlan({ ...loan, tenorDays: 60 })).toEqual({
      ok: false,
      reason: "TERM_OUT_OF_RANGE",
    });
    expect(mirrorPlan({ ...loan, tenorDays: 37 * 30 })).toEqual({
      ok: false,
      reason: "TERM_OUT_OF_RANGE",
    });
    // An older weekly loan is not a month term.
    expect(mirrorPlan({ ...loan, tenorDays: 28, installmentDays: 7 })).toEqual({
      ok: false,
      reason: "TERM_OUT_OF_RANGE",
    });
    expect(mirrorPlan({ ...loan, principal: 1_999_999 })).toEqual({
      ok: false,
      reason: "PRINCIPAL_OUT_OF_RANGE",
    });
    expect(mirrorPlan({ ...loan, product: "invoice" })).toEqual({
      ok: false,
      reason: "INVOICE_NOT_MIRRORED",
    });
  });

  it("counts days late the way the contract does: installments 30 days apart", () => {
    const loan: ChainLoan = {
      status: 2,
      termMonths: 4,
      aprBps: 900,
      principal: units(5_000_000),
      funded: units(5_000_000),
      startedAt: 1_000_000n,
      totalDue: units(4_000_000),
      repaid: 0n,
    };
    const firstDue = 1_000_000 + 30 * 86_400;
    expect(chainDaysPastDue(loan, firstDue)).toBe(0);
    expect(chainDaysPastDue(loan, firstDue + 5 * 86_400)).toBe(5);
    expect(chainDaysPastDue(loan, firstDue + 91 * 86_400)).toBe(91);
    // One installment paid: the second, due 60 days in, is the oldest unpaid.
    expect(
      chainDaysPastDue(
        { ...loan, repaid: loan.totalDue / 4n },
        1_000_000 + 65 * 86_400,
      ),
    ).toBe(5);
    expect(chainDaysPastDue({ ...loan, repaid: loan.totalDue }, 9e9)).toBe(0);
    // Nothing is owed until the first lender sets the rate.
    expect(chainDaysPastDue({ ...loan, totalDue: 0n, aprBps: 0 }, 9e9)).toBe(0);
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
    loanId = await scoredLoan({ principal: 5_000_000, termMonths: 4 });
    await credit(t.admin, {
      userId: lender,
      kind: "topup",
      amount: 30_000_000,
    });
  });

  async function scoredLoan(input: {
    principal: number;
    termMonths: number;
  }): Promise<string> {
    const [row] = await t.admin
      .insert(directLoans)
      .values({
        borrowerUserId: borrower,
        businessName: "Warung Bu Sari",
        purpose: "Tambah stok",
        requested: input.principal,
        principal: input.principal,
        // No rate: the first lender names it.
        aprBps: null,
        tenorDays: input.termMonths * 30,
        installmentDays: 30,
        status: "verifying",
        incomeClaimId: `claim-${input.termMonths}`,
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
      aprBps: RATE,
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
      // A share's job key ends in the share's id: `key` is its start.
      .where(
        or(
          eq(relayerJobs.idempotencyKey, key),
          like(relayerJobs.idempotencyKey, `${key}:%`),
        ),
      );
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
      4,
      row.chainAttestationId,
    ]);
    // The book works out what is owed when the first lender names the rate.
    expect(row.chainTotalDue).toBeNull();
    // The salt is kept encrypted; the commitment names no one.
    expect(row.chainSaltEnc).toBeTruthy();
    expect(JSON.stringify(queued[0]?.args)).not.toContain("Warung");

    // Asked again (a retried request): nothing new.
    await t.db.transaction((tx) => mirrorOpened(tx, chain, row, NOW_MS));
    expect(await jobs()).toHaveLength(2);
  });

  it("skips a loan the contract would refuse, and says why", async () => {
    await t.admin.delete(directLoans).where(eq(directLoans.id, loanId));
    loanId = await scoredLoan({ principal: 5_000_000, termMonths: 2 });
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
        [(await loan()).chainLoanId, "100000000", RATE],
      ],
      [
        "fund",
        expect.stringMatching(new RegExp(`^direct:${loanId}:fund:1000000:`)),
        [(await loan()).chainLoanId, "400000000", RATE],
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

  it("keeps a sender's jobs in the order they were queued", async () => {
    await accept();
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    await fund(1_000_000);
    await fund(1_000_000);
    const all = await jobs();
    for (const sender of ["relayer", "bridge"]) {
      const mine = all.filter((job) => job.sender === sender);
      const times = mine.map((job) => job.createdAt.getTime());
      // Strictly increasing: no tie left for a random id to break.
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(new Set(times).size).toBe(times.length);
    }
    expect(
      all
        .filter((job) => job.sender === "bridge")
        .map((job) => job.functionName),
    ).toEqual(["approve", "fund", "fund"]);
  });

  it("gives a saldo share back when the book refuses custody's fund", async () => {
    await accept();
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    const before = await walletBalance(t.admin, lender);
    await fund(1_000_000);
    await fund(2_000_000);
    await t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "ExceedsRemaining" })
      .where(like(relayerJobs.idempotencyKey, `direct:${loanId}:fund:0:%`));
    expect(await reverseRefusedCustodyShares(t.db, NOW_MS)).toBe(1);
    // Twice changes nothing.
    expect(await reverseRefusedCustodyShares(t.db, NOW_MS)).toBe(0);
    expect(await walletBalance(t.admin, lender)).toBe(before - 2_000_000);
    const shares = await t.admin
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(shares.filter((row) => row.reversedAt !== null)).toHaveLength(1);
    const row = await loan();
    expect(row.chainError).toMatch(
      /^drift: custody fund refused \(ExceedsRemaining\)/,
    );
    const view = await fund(1_000_000);
    // The given-back share no longer counts.
    expect(view.funded).toBe(3_000_000);
  });

  describe("a loan's rate follows the book's", () => {
    /** What the book says of the loan: `funded` Rupiah at `aprBps`. */
    const book = (aprBps: number, funded = 0): ChainLoan => ({
      status: 1,
      termMonths: 4,
      aprBps,
      principal: units(5_000_000),
      funded: units(funded),
      startedAt: 0n,
      totalDue: aprBps === 0 ? 0n : units(5_300_000),
      repaid: 0n,
    });
    const reconcile = (onBook: ChainLoan) =>
      reconcileDirectChain(t.db, chain, { loanOf: async () => onBook }, NOW_MS);
    const fundAt = (amount: number, aprBps: number) =>
      fundDirectLoan(t.db, {
        loanId,
        userId: lender,
        amount,
        aprBps,
        riskAccepted: true,
        nowMs: NOW_MS,
        chain,
      });
    const refuse = (key: string, reason = "RateMismatch") =>
      t.admin
        .update(relayerJobs)
        .set({ status: "reverted", lastError: reason })
        .where(like(relayerJobs.idempotencyKey, key));
    const open = async () => {
      await accept();
      await confirm(`direct:${loanId}:create`, handlers.created, [
        "LoanCreated",
      ]);
    };

    it("takes the book's rate when custody's share at another rate is refused", async () => {
      await open();
      await fundAt(1_000_000, 1_000);
      expect((await loan()).aprBps).toBe(1_000);
      // A wallet fixed the book at 9% first: custody's fund at 10% is refused.
      await refuse(`direct:${loanId}:fund:0:%`);
      expect(await reverseRefusedCustodyShares(t.db, NOW_MS)).toBe(1);
      // The share was given back but the rate is still the refused one.
      expect((await loan()).aprBps).toBe(1_000);
      await reconcile(book(900, 1_000_000));
      const row = await loan();
      expect(row.aprBps).toBe(900);
      expect(row.chainError).toMatch(/rate 1000 in the database, 900 on chain/);
      // Nobody is asked for the refused rate any more.
      await expect(fundAt(1_000_000, 1_000)).rejects.toMatchObject({
        status: 409,
        code: "RATE_MISMATCH",
      });
      expect((await fundAt(1_000_000, 900)).aprBps).toBe(900);
    });

    it("lets go of the rate when the book has none and no share is left", async () => {
      await open();
      await fundAt(1_000_000, 1_000);
      await refuse(`direct:${loanId}:fund:0:%`, "ExceedsRemaining");
      await reverseRefusedCustodyShares(t.db, NOW_MS);
      await reconcile(book(0));
      expect((await loan()).aprBps).toBeNull();
      // The next lender names a rate afresh.
      expect((await fundAt(1_000_000, 800)).aprBps).toBe(800);
    });

    it("keeps the rate while a share or a custody fund is still on its way", async () => {
      await open();
      await fundAt(1_000_000, 1_000);
      // The book has none yet: custody's fund is queued, not mined.
      await reconcile(book(0));
      expect((await loan()).aprBps).toBe(1_000);
      await refuse(`direct:${loanId}:fund:0:%`, "ExceedsRemaining");
      await reverseRefusedCustodyShares(t.db, NOW_MS);
      // A new share is on its way at the same rate when the book is read.
      await fundAt(1_000_000, 1_000);
      await reconcile(book(0));
      expect((await loan()).aprBps).toBe(1_000);
    });

    it("expects a rate of 0 and nothing owed on an unfunded loan", async () => {
      await open();
      const before = await loan();
      expect(before.aprBps).toBeNull();
      await reconcile(book(0));
      expect(await loan()).toMatchObject({ aprBps: null, chainError: null });
    });

    it("notes a rate mismatch on a started loan without rewriting its rate", async () => {
      await open();
      await fundAt(5_000_000, 1_000);
      expect((await loan()).status).toBe("active");
      await reconcile({ ...book(900, 5_000_000), status: 2, startedAt: 1n });
      expect(await loan()).toMatchObject({
        aprBps: 1_000,
        chainError: expect.stringMatching(
          /rate 1000 in the database, 900 on chain/,
        ),
      });
    });

    it("sends the share that follows a refused one, which must not reuse its job", async () => {
      await open();
      await fundAt(1_000_000, 900);
      const [first] = await t.admin
        .select()
        .from(relayerJobs)
        .where(like(relayerJobs.idempotencyKey, `direct:${loanId}:fund:0:%`));
      await refuse(`direct:${loanId}:fund:0:%`, "ExceedsRemaining");
      await reverseRefusedCustodyShares(t.db, NOW_MS);
      // The same room is filled again: its job is a new one.
      await fundAt(1_000_000, 900);
      const sent = (await jobs()).filter((job) => job.functionName === "fund");
      expect(sent).toHaveLength(2);
      expect(new Set(sent.map((job) => job.idempotencyKey)).size).toBe(2);
      expect(sent.map((job) => job.status)).toEqual(["reverted", "queued"]);
      expect(first?.idempotencyKey).toBe(sent[0]?.idempotencyKey);
      // The new share is tied to the new job, so a refusal gives it back too.
      const live = await t.admin
        .select()
        .from(directContributions)
        .where(eq(directContributions.loanId, loanId));
      expect(
        live
          .filter((row) => row.reversedAt === null)
          .map((row) => row.chainJobKey),
      ).toEqual([sent[1]?.idempotencyKey]);
    });
  });

  describe("a request from before months, once its window is over", () => {
    const OLD_BOOK = getAddress("0x9999999999999999999999999999999999999999");
    /** What the migration leaves: listed and on the old book, window long over. */
    async function legacy() {
      await t.admin
        .update(directLoans)
        .set({
          status: "open",
          aprBps: 900,
          tenorDays: 84,
          installmentDays: 7,
          acceptedAt: new Date(NOW_MS),
          listedAt: new Date(NOW_MS - 30 * 86_400_000),
          chainLoanId: `0x${"ab".repeat(32)}`,
          chainBook: OLD_BOOK,
          chainStatus: "open",
        })
        .where(eq(directLoans.id, loanId));
    }
    const asLender = (overrides: object = {}) => ({
      loanId,
      userId: lender,
      amount: 1_000_000,
      aprBps: 900,
      riskAccepted: true,
      nowMs: NOW_MS,
      ...overrides,
    });

    it("takes no money: funding finds it closed and gives back what was in it", async () => {
      await legacy();
      await t.admin.insert(directContributions).values({
        loanId,
        lenderUserId: lender,
        amount: 2_000_000,
      });
      const before = await walletBalance(t.admin, lender);
      await expect(fundDirectLoan(t.db, asLender())).rejects.toMatchObject({
        code: "LOAN_NOT_OPEN",
      });
      expect((await loan()).status).toBe("cancelled");
      expect(await walletBalance(t.admin, lender)).toBe(before + 2_000_000);
    });

    it("is refused before any swap or signature, too", async () => {
      await legacy();
      await expect(checkDirectFunding(t.db, asLender())).rejects.toMatchObject({
        code: "LOAN_NOT_OPEN",
      });
    });

    it("is cancelled on the book it is on, not the configured one", async () => {
      await legacy();
      // Anyone looking at it closes it: the window is over.
      await directOverview(t.db, borrower, NOW_MS);
      expect((await loan()).status).toBe("cancelled");
      await reconcileDirectChain(
        t.db,
        chain,
        { loanOf: async () => ({ ...(await openOnBook()) }) },
        NOW_MS,
      );
      const cancel = (await jobs()).find(
        (job) => job.functionName === "cancel",
      );
      expect(cancel?.toAddress).toBe(OLD_BOOK);
      expect(cancel?.toAddress).not.toBe(chain.book);
    });

    it("is cancelled even when the old book cannot be read", async () => {
      await legacy();
      await t.admin
        .update(directLoans)
        .set({ status: "cancelled", rejectReason: "UNFILLED" })
        .where(eq(directLoans.id, loanId));
      await reconcileDirectChain(
        t.db,
        chain,
        {
          loanOf: async () => {
            throw new Error("not a book");
          },
        },
        NOW_MS,
      );
      const cancel = (await jobs()).find(
        (job) => job.functionName === "cancel",
      );
      expect(cancel?.toAddress).toBe(OLD_BOOK);
    });

    const openOnBook = async (): Promise<ChainLoan> => ({
      status: 1,
      termMonths: 3,
      aprBps: 900,
      principal: units(5_000_000),
      funded: 0n,
      startedAt: 0n,
      totalDue: units(5_300_000),
      repaid: 0n,
    });
  });

  it("leaves a refused share alone on a request the database already closed", async () => {
    await accept();
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    const before = await walletBalance(t.admin, lender);
    await fund(1_000_000);
    await cancelDirectLoan(t.db, {
      loanId,
      userId: borrower,
      nowMs: NOW_MS,
      chain,
    });
    await t.admin
      .update(relayerJobs)
      .set({ status: "reverted" })
      .where(like(relayerJobs.idempotencyKey, `direct:${loanId}:fund:0:%`));
    expect(await reverseRefusedCustodyShares(t.db, NOW_MS)).toBe(0);
    // Refunded once, by the cancel.
    expect(await walletBalance(t.admin, lender)).toBe(before);
  });

  it("ties a share funded before create to the catch-up job", async () => {
    await accept();
    await fund(1_000_000);
    await confirm(`direct:${loanId}:create`, handlers.created, ["LoanCreated"]);
    const [share] = await t.admin
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(share?.chainJobKey).toBe(`direct:${loanId}:fund:catchup`);
  });

  it("reconciles with the contract and queues what the database decided", async () => {
    await accept();
    const read: ChainLoan = {
      status: 1,
      termMonths: 4,
      // Nothing is owed and no rate is set until the first lender funds.
      aprBps: 0,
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
      termMonths: 4,
      aprBps: RATE,
      principal: units(5_000_000),
      funded: units(5_000_000),
      startedAt: BigInt(nowS - (days + 30) * 86_400),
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

describe("mirroring level 2 invoices (stage 3)", () => {
  let t: TestDb;
  let borrower: string;
  let lender: string;
  let loanId: string;
  const TODAY = new Date(NOW_MS).toISOString().slice(0, 10);
  const inDays = (days: number) =>
    new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86_400_000)
      .toISOString()
      .slice(0, 10);
  const ADVANCE = 56_000_000;
  const custody = chain.custody;
  const handlers = directChainHandlers(chain);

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
      .values([{ privyDid: "did:privy:seller" }, { privyDid: "did:privy:l2" }])
      .returning({ id: users.id });
    borrower = made[0]?.id ?? "";
    lender = made[1]?.id ?? "";
    await t.admin.insert(directIdentities).values([
      { userId: borrower, status: "verified" },
      { userId: lender, status: "verified" },
    ]);
    await credit(t.admin, {
      userId: lender,
      kind: "topup",
      amount: 80_000_000,
    });
    loanId = await listedInvoice({ advance: ADVANCE, dueInDays: 45 });
  });

  /** An invoice the buyer confirmed: listed for lenders. */
  async function listedInvoice(input: {
    advance: number;
    dueInDays: number;
  }): Promise<string> {
    const [row] = await t.admin
      .insert(directLoans)
      .values({
        borrowerUserId: borrower,
        product: "invoice",
        businessName: "Kafe Senja",
        purpose: "Beli bahan baku",
        requested: input.advance,
        principal: input.advance,
        aprBps: GRADE_APR_BPS.A,
        tenorDays: input.dueInDays,
        status: "open",
        incomeClaimId: `claim-inv-${input.advance}`,
        score: 88,
        grade: "A",
        rulesVersion: "test",
        verifiedAt: new Date(NOW_MS),
        acceptedAt: new Date(NOW_MS),
        listedAt: new Date(NOW_MS),
      })
      .returning({ id: directLoans.id });
    const id = row?.id ?? "";
    await t.admin.insert(directInvoices).values({
      loanId: id,
      invoiceHmac: `hmac-${id}`,
      buyerName: "PT Pembeli",
      amount: Math.ceil(input.advance / 0.7),
      issueDate: TODAY,
      dueDate: inDays(input.dueInDays),
      buyerPayments: 6,
      claimId: `inv-claim-${id}`,
    });
    return id;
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
      .where(like(relayerJobs.idempotencyKey, "direct:%"))
      .orderBy(asc(relayerJobs.createdAt));
  const tokens = () =>
    t.admin
      .select()
      .from(directBookTokens)
      .orderBy(asc(directBookTokens.tokenId));
  const open = async () => {
    const row = await loan();
    const [invoice] = await t.admin
      .select()
      .from(directInvoices)
      .where(eq(directInvoices.loanId, loanId));
    await t.db.transaction((tx) =>
      mirrorOpened(tx, chain, row, NOW_MS, invoice),
    );
  };
  const fund = (amount: number) =>
    fundDirectLoan(t.db, {
      loanId,
      userId: lender,
      amount,
      riskAccepted: true,
      nowMs: NOW_MS,
      chain,
    });
  /** Confirms a job with these InvoiceBook logs (args as the relayer decodes them). */
  async function confirm(
    key: string,
    handler: typeof handlers.created,
    logs: Array<{ eventName: string; args?: Record<string, unknown> }>,
  ): Promise<void> {
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      // A share's job key ends in the share's id: `key` is its start.
      .where(
        or(
          eq(relayerJobs.idempotencyKey, key),
          like(relayerJobs.idempotencyKey, `${key}:%`),
        ),
      );
    if (!job) throw new Error(`no job ${key}`);
    const { chainLoanId } = await loan();
    const receipt: JobReceipt = {
      blockNumber: 1,
      status: "success",
      logs: logs.map((log) => ({
        address: chain.invoiceBook,
        eventName: log.eventName,
        args: { id: chainLoanId, ...log.args },
      })),
    };
    await t.db.transaction((tx) =>
      handler(
        tx,
        { ...job, txHash: `0x${"77".repeat(32)}` } as JobRow,
        receipt,
      ),
    );
    await t.admin
      .update(relayerJobs)
      .set({ status: "confirmed" })
      .where(eq(relayerJobs.id, job.id));
  }
  const fundedLog = (
    tokenId: number,
    amount: number,
    by: Address = custody,
  ) => ({
    eventName: "Funded",
    args: {
      lender: by,
      tokenId: String(tokenId),
      amount: units(amount).toString(),
    },
  });

  it("plans the advance, the days to the due date and one total under the ceiling", () => {
    const plan = invoicePlan(
      { product: "invoice", principal: ADVANCE, aprBps: 3_500 },
      { dueDate: inDays(45) },
      NOW_MS,
    );
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.termDays).toBe(45);
    expect(plan.advance).toBe(units(ADVANCE));
    expect(plan.totalDue).toBeGreaterThan(plan.advance);
    expect(plan.totalDue).toBeLessThanOrEqual(
      invoiceCeilingDue(plan.advance, 3_500, 45),
    );
    expect(plan.totalDue % 100n).toBe(0n);
  });

  it("creates on InvoiceBook once, with custody as the borrower", async () => {
    await open();
    const queued = await jobs();
    expect(queued.map((job) => job.idempotencyKey)).toEqual([
      `direct:${loanId}:record`,
      `direct:${loanId}:create`,
    ]);
    const create = queued[1];
    expect(create?.toAddress).toBe(chain.invoiceBook);
    expect(create?.abiRef).toBe("invoiceBook");
    const row = await loan();
    expect(create?.args).toEqual([
      row.chainLoanId,
      custody,
      String(units(ADVANCE)),
      GRADE_APR_BPS.A,
      45,
      row.chainTotalDue,
      row.chainAttestationId,
    ]);
    expect(row).toMatchObject({
      chainStatus: "opening",
      chainBook: chain.invoiceBook,
      chainToken: chain.creditSft,
    });
    await open();
    expect(await jobs()).toHaveLength(2);
  });

  it("skips an advance or a term InvoiceBook would refuse, and says why", async () => {
    await t.admin.delete(directInvoices);
    await t.admin.delete(directLoans);
    loanId = await listedInvoice({ advance: 10_000_000, dueInDays: 45 });
    await open();
    expect(await loan()).toMatchObject({
      chainStatus: "skipped",
      chainError: "ADVANCE_OUT_OF_RANGE",
    });
    // One unfinished request per borrower: close the first.
    await t.admin
      .update(directLoans)
      .set({ status: "cancelled" })
      .where(eq(directLoans.id, loanId));
    loanId = await listedInvoice({ advance: ADVANCE, dueInDays: 20 });
    await open();
    expect(await loan()).toMatchObject({
      chainStatus: "skipped",
      chainError: "TERM_OUT_OF_RANGE",
    });
    expect(await jobs()).toEqual([]);
  });

  it("records custody's share token from its own Funded event", async () => {
    await open();
    await fund(20_000_000);
    await confirm(`direct:${loanId}:create`, handlers.created, [
      { eventName: "InvoiceCreated" },
    ]);
    const fundJob = (await jobs()).find(
      (job) => job.idempotencyKey === `direct:${loanId}:fund:catchup`,
    );
    expect(fundJob).toMatchObject({
      toAddress: chain.invoiceBook,
      abiRef: "invoiceBook",
      functionName: "fund",
    });
    await confirm(`direct:${loanId}:fund:catchup`, handlers.step, [
      fundedLog(7, 20_000_000),
      // Someone else's share in the same block is not custody's.
      fundedLog(8, 1_000_000, "0x1111111111111111111111111111111111111111"),
    ]);
    expect(await tokens()).toEqual([
      expect.objectContaining({
        loanId,
        tokenId: "7",
        holder: "custody",
        units: String(units(20_000_000)),
      }),
    ]);
    // A replayed receipt records nothing twice.
    const { chainLoanId } = await loan();
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.idempotencyKey, `direct:${loanId}:fund:catchup`));
    await t.db.transaction(async (tx) => {
      await handlers.step(tx, job as JobRow, {
        blockNumber: 1,
        status: "success",
        logs: [
          {
            address: chain.invoiceBook,
            ...fundedLog(7, 20_000_000),
            args: { id: chainLoanId, ...fundedLog(7, 20_000_000).args },
          },
        ],
      });
    });
    expect(await tokens()).toHaveLength(1);
  });

  it("repays the whole total once at the end, then claims custody's tokens", async () => {
    await open();
    await confirm(`direct:${loanId}:create`, handlers.created, [
      { eventName: "InvoiceCreated" },
    ]);
    const active = await fund(ADVANCE);
    expect(active.status).toBe("active");
    await confirm(`direct:${loanId}:fund:0`, handlers.step, [
      fundedLog(7, ADVANCE),
      { eventName: "Activated", args: { advance: String(units(ADVANCE)) } },
    ]);
    expect((await loan()).chainStatus).toBe("active");

    // A part payment moves nothing on chain: the book takes one payment.
    await payDirectLoan(t.db, {
      loanId,
      userId: borrower,
      amount: 10_000_000,
      nowMs: NOW_MS,
      chain,
    });
    expect(
      (await jobs()).filter((job) => job.functionName === "repay"),
    ).toEqual([]);

    await credit(t.admin, {
      userId: borrower,
      kind: "topup",
      amount: 5_000_000,
    });
    const paid = await payDirectLoan(t.db, {
      loanId,
      userId: borrower,
      amount: (active.totalDue ?? 0) - 10_000_000,
      nowMs: NOW_MS,
      chain,
    });
    expect(paid.status).toBe("repaid");
    const repays = (await jobs()).filter((job) => job.functionName === "repay");
    expect(repays.map((job) => [job.idempotencyKey, job.args])).toEqual([
      [
        `direct:${loanId}:repay:final`,
        [(await loan()).chainLoanId, (await loan()).chainTotalDue],
      ],
    ]);
    // The book's total covers at least what the database charged.
    expect(BigInt((await loan()).chainTotalDue ?? 0)).toBeGreaterThanOrEqual(
      units(active.totalDue ?? 0),
    );

    await confirm(`direct:${loanId}:repay:final`, handlers.step, [
      { eventName: "Repaid" },
      { eventName: "Closed" },
    ]);
    expect((await loan()).chainStatus).toBe("repaid");
    const claims = (await jobs()).filter((job) =>
      ["claim", "claimPlatform"].includes(job.functionName),
    );
    expect(claims.map((job) => [job.functionName, job.args])).toEqual([
      ["claim", ["7"]],
      ["claimPlatform", [(await loan()).chainLoanId]],
    ]);
  });

  it("marks default only 90 days after the invoice's due date", async () => {
    await open();
    await t.admin
      .update(directLoans)
      .set({ status: "defaulted", chainStatus: "active" })
      .where(eq(directLoans.id, loanId));
    const nowS = Math.floor(NOW_MS / 1000);
    const invoice = (daysPastDue: number): ChainInvoice => ({
      status: 2,
      termDays: 45,
      startedAt: BigInt(nowS - (45 + daysPastDue) * 86_400),
      advance: units(ADVANCE),
      funded: units(ADVANCE),
      totalDue: units(ADVANCE + 1_000_000),
      repaid: 0n,
    });
    const reader = (days: number) => ({
      loanOf: async (): Promise<ChainLoan> => {
        throw new Error("not a level 1 loan");
      },
      invoiceOf: async () => invoice(days),
    });
    await reconcileDirectChain(t.db, chain, reader(80), NOW_MS);
    expect(
      (await jobs()).some((job) => job.functionName === "markDefault"),
    ).toBe(false);
    await reconcileDirectChain(t.db, chain, reader(91), NOW_MS);
    const marks = (await jobs()).filter(
      (job) => job.functionName === "markDefault",
    );
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({
      toAddress: chain.invoiceBook,
      abiRef: "invoiceBook",
    });
  });

  it("cancels on InvoiceBook and refunds each of custody's tokens", async () => {
    await open();
    await confirm(`direct:${loanId}:create`, handlers.created, [
      { eventName: "InvoiceCreated" },
    ]);
    await fund(10_000_000);
    await fund(5_000_000);
    await confirm(`direct:${loanId}:fund:0`, handlers.step, [
      fundedLog(7, 10_000_000),
    ]);
    await confirm(`direct:${loanId}:fund:10000000`, handlers.step, [
      fundedLog(9, 5_000_000),
    ]);
    await cancelDirectLoan(t.db, {
      loanId,
      userId: borrower,
      nowMs: NOW_MS,
      chain,
    });
    const cancel = (await jobs()).find((job) => job.functionName === "cancel");
    expect(cancel).toMatchObject({
      toAddress: chain.invoiceBook,
      abiRef: "invoiceBook",
    });
    await confirm(`direct:${loanId}:cancel`, handlers.cancelled, [
      { eventName: "Cancelled" },
    ]);
    expect((await loan()).chainStatus).toBe("cancelled");
    const refunds = (await jobs()).filter(
      (job) => job.functionName === "refund",
    );
    expect(refunds.map((job) => [job.idempotencyKey, job.args])).toEqual([
      [`direct:${loanId}:refund:7`, ["7"]],
      [`direct:${loanId}:refund:9`, ["9"]],
    ]);
    // The database gave the lender's saldo back at cancel, as before.
    expect(await walletBalance(t.admin, lender)).toBe(80_000_000);
  });
});
