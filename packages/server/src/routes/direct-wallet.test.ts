/**
 * Stage 2: a lender funds a mirrored level 1 loan from their own wallet on
 * DirectLoanBook, claims returns and takes a refund there. The database learns
 * about it only from verified receipts. The chain is faked.
 */
import { GRADE_APR_BPS } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directBookEntries,
  directContributions,
  directIdentities,
  directLoans,
  relayerJobs,
  users,
  walletEntries,
} from "../db/schema";
import {
  type BookEvent,
  type BookReceipt,
  type ChainLoan,
  type DirectBookGateway,
  type DirectChain,
  directChainOf,
  reconcileDirectChain,
  units,
} from "../services/direct-chain";
import { payDirectLoan } from "../services/direct-loans";
import { credit } from "../services/wallet";
import { type TestApp, testApp, testConfig } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

const LENDER = "did:privy:wallet-lender";
const SALDO_LENDER = "did:privy:saldo-lender";
const OTHER = "did:privy:other-lender";
const BORROWER = "did:privy:wallet-borrower";
const WALLET = getAddress("0x1111111111111111111111111111111111111111");
const OTHER_WALLET = getAddress("0x3333333333333333333333333333333333333333");
const BOOK = getAddress("0x5555555555555555555555555555555555555555");
const ELSEWHERE = getAddress("0x6666666666666666666666666666666666666666");
const CHAIN_ID: Hex = `0x${"ab".repeat(32)}`;
const OTHER_ID: Hex = `0x${"cd".repeat(32)}`;
const PRINCIPAL = 5_000_000;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

const fake = {
  receipts: new Map<Hex, BookReceipt>(),
  claimable: 0n,
  share: 0n,
  loan: null as ChainLoan | null,
};
const book: DirectBookGateway = {
  receipt: async (h) => fake.receipts.get(h.toLowerCase() as Hex) ?? null,
  claimable: async () => fake.claimable,
  shareOf: async () => fake.share,
  loanOf: async () => {
    if (!fake.loan) throw new Error("no loan");
    return fake.loan;
  },
};

/** A successful call to the book with these events. */
function mined(
  n: number,
  events: Array<Partial<BookEvent> & Pick<BookEvent, "eventName">>,
  overrides: Partial<BookReceipt> = {},
): Hex {
  const h = hash(n);
  fake.receipts.set(h, {
    success: true,
    to: BOOK,
    from: WALLET,
    events: events.map((event) => ({
      address: BOOK,
      id: CHAIN_ID,
      lender: WALLET,
      amount: 0n,
      ...event,
    })),
    ...overrides,
  });
  return h;
}
const funded = (n: number, rupiah: number, extra: Partial<BookEvent> = {}) =>
  mined(n, [{ eventName: "Funded", amount: units(rupiah), ...extra }]);

let t: TestApp;
let loanId: string;
let borrowerId: string;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS, undefined, { directBook: book });
});
afterAll(async () => {
  await t.close();
});

async function account(
  did: string,
  role: "lender" | "borrower" | null,
  wallet: Address | null,
): Promise<string> {
  await t.call(did, "GET", "/me");
  const [row] = await t.db
    .update(users)
    .set({ walletAddress: wallet, role })
    .where(eq(users.privyDid, did))
    .returning({ id: users.id });
  if (!row) throw new Error("no user");
  await t.db
    .insert(directIdentities)
    .values({ userId: row.id, status: "verified" });
  return row.id;
}

beforeEach(async () => {
  await t.reset();
  fake.receipts.clear();
  fake.claimable = 0n;
  fake.share = 0n;
  fake.loan = null;
  await account(LENDER, "lender", WALLET);
  await account(OTHER, "lender", OTHER_WALLET);
  borrowerId = await account(BORROWER, null, null);
  const [loan] = await t.db
    .insert(directLoans)
    .values({
      borrowerUserId: borrowerId,
      businessName: "Warung Bu Sari",
      purpose: "Tambah stok",
      requested: PRINCIPAL,
      principal: PRINCIPAL,
      aprBps: GRADE_APR_BPS.A,
      tenorDays: 28,
      status: "open",
      incomeClaimId: "claim-1",
      score: 88,
      grade: "A",
      rulesVersion: "test",
      verifiedAt: new Date(TEST_NOW_MS),
      acceptedAt: new Date(TEST_NOW_MS),
      listedAt: new Date(TEST_NOW_MS),
      chainLoanId: CHAIN_ID,
      chainBook: BOOK,
      chainStatus: "open",
    })
    .returning({ id: directLoans.id });
  loanId = loan?.id ?? "";
});

const fundWallet = (txHash: Hex, did = LENDER) =>
  t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet`, {
    txHash,
    riskAccepted: true,
  });
const saldo = async (did: string): Promise<number> =>
  ((await (await t.call(did, "GET", "/wallet")).json()) as { balance: number })
    .balance;
const loanRow = async () => {
  const [row] = await t.db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!row) throw new Error("no loan");
  return row;
};

describe("funding from the lender's wallet", () => {
  it("records a verified share once, without touching the saldo", async () => {
    const tx = funded(1, 1_000_000);
    const first = await fundWallet(tx);
    expect(first.status).toBe(200);
    const view = (await first.json()) as Record<string, unknown>;
    expect(view).toMatchObject({
      status: "open",
      funded: 1_000_000,
      myShare: 1_000_000,
      myWalletShare: 1_000_000,
    });
    expect(await saldo(LENDER)).toBe(0);

    const again = await fundWallet(tx);
    expect(again.status).toBe(200);
    const rows = await t.db
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "wallet", txHash: tx });
    expect((await loanRow()).chainError).toBeNull();
    // Custody queues nothing for a share already in the book.
    expect(await t.db.select().from(relayerJobs)).toEqual([]);
  });

  it("starts the loan when the wallet share fills it, like a saldo share", async () => {
    const tx = mined(2, [
      { eventName: "Funded", amount: units(PRINCIPAL) },
      { eventName: "Activated", lender: null, amount: units(PRINCIPAL) },
    ]);
    const response = await fundWallet(tx);
    expect(response.status).toBe(200);
    const view = (await response.json()) as {
      status: string;
      installments: unknown[];
    };
    expect(view.status).toBe("active");
    expect(view.installments).toHaveLength(4);
    expect(await saldo(BORROWER)).toBe(PRINCIPAL);
    expect(await saldo(LENDER)).toBe(0);
    const row = await loanRow();
    expect(row.chainStatus).toBe("active");
    expect(row.chainError).toBeNull();
  });

  it("refuses another wallet's transaction", async () => {
    const tx = funded(3, 1_000_000, { lender: OTHER_WALLET });
    const response = await fundWallet(tx);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "TX_NOT_YOURS" });
    // Recorded for its real sender, it is still not someone else's.
    expect((await fundWallet(tx, OTHER)).status).toBe(200);
    expect((await fundWallet(tx)).status).toBe(403);
  });

  it("refuses a transaction for another loan or another contract", async () => {
    const otherLoan = funded(4, 1_000_000, { id: OTHER_ID });
    expect(await (await fundWallet(otherLoan)).json()).toEqual({
      error: "NO_MATCHING_ONCHAIN_EVENT",
    });
    const otherBook = mined(
      5,
      [{ eventName: "Funded", amount: units(1_000_000) }],
      { to: ELSEWHERE },
    );
    expect(await (await fundWallet(otherBook)).json()).toEqual({
      error: "NO_MATCHING_ONCHAIN_EVENT",
    });
    const unknown = await fundWallet(hash(77));
    expect(await unknown.json()).toEqual({
      error: "NO_MATCHING_ONCHAIN_EVENT",
    });
  });

  it("refuses a reverted transaction", async () => {
    const tx = mined(6, [], { success: false });
    const response = await fundWallet(tx);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "TX_REVERTED" });
  });

  it("refuses a loan that is not on the book", async () => {
    await t.db
      .update(directLoans)
      .set({ chainStatus: "skipped" })
      .where(eq(directLoans.id, loanId));
    const response = await fundWallet(funded(7, 1_000_000));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "LOAN_NOT_ON_CHAIN" });
  });

  it("does not let the borrower fund their own loan", async () => {
    const response = await fundWallet(funded(8, 1_000_000), BORROWER);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "OWN_LOAN" });
  });

  it("needs a bound wallet and the risk statement", async () => {
    await t.db
      .update(users)
      .set({ walletAddress: null })
      .where(eq(users.privyDid, LENDER));
    expect(await (await fundWallet(funded(9, 1_000_000))).json()).toEqual({
      error: "WALLET_NOT_BOUND",
    });
    const unsigned = await t.call(
      OTHER,
      "POST",
      `/direct-loans/${loanId}/fund-wallet`,
      { txHash: hash(9) },
    );
    expect(await unsigned.json()).toEqual({ error: "CONSENT_REQUIRED" });
  });

  it("trusts the chain over the database, and says drift", async () => {
    // The database already counts Rp4.5m from saldo that the book does not have.
    const saldoLender = await account(SALDO_LENDER, "lender", null);
    await t.db.insert(directContributions).values({
      loanId,
      lenderUserId: saldoLender,
      amount: 4_500_000,
    });
    const response = await fundWallet(funded(10, 1_000_000));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { funded: number }).funded).toBe(
      5_500_000,
    );
    expect((await loanRow()).chainError).toMatch(
      /^drift: .*above what was left/,
    );
  });
});

describe("returns of a wallet share", () => {
  async function activeLoan(): Promise<string> {
    const saldoLender = await account(SALDO_LENDER, "lender", null);
    await credit(t.db, {
      userId: saldoLender,
      kind: "topup",
      amount: 3_000_000,
    });
    await fundWallet(funded(20, 2_000_000));
    const response = await t.call(
      SALDO_LENDER,
      "POST",
      `/direct-loans/${loanId}/fund`,
      { amount: 3_000_000, riskAccepted: true },
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe(
      "active",
    );
    return saldoLender;
  }

  it("pays saldo shares into the saldo and keeps wallet shares in the book", async () => {
    const saldoLender = await activeLoan();
    await credit(t.db, {
      userId: borrowerId,
      kind: "topup",
      amount: 1_000_000,
    });
    await payDirectLoan(t.db, {
      loanId,
      userId: borrowerId,
      amount: 1_000_000,
      nowMs: TEST_NOW_MS,
    });
    const returns = await t.db
      .select()
      .from(walletEntries)
      .where(
        and(eq(walletEntries.kind, "return"), eq(walletEntries.loanId, loanId)),
      );
    expect(returns.map((row) => row.userId)).toEqual([saldoLender]);
    expect(returns[0]?.amount).toBe(600_000);
    const owed = await t.db
      .select()
      .from(directBookEntries)
      .where(eq(directBookEntries.loanId, loanId));
    expect(owed.map((row) => [row.kind, row.amount])).toEqual([
      ["owed", 400_000],
    ]);
    expect(await saldo(LENDER)).toBe(0);

    const view = (await (
      await t.call(LENDER, "GET", "/direct-loans")
    ).json()) as {
      lending: Array<{ received: number; myWalletShare: number }>;
    };
    expect(view.lending[0]).toMatchObject({
      received: 400_000,
      myWalletShare: 2_000_000,
    });
  });

  it("reads what the wallet can claim from the book", async () => {
    await activeLoan();
    fake.claimable = 40_012_345n;
    const response = await t.call(
      LENDER,
      "GET",
      `/direct-loans/${loanId}/claimable`,
    );
    expect(await response.json()).toEqual({
      units: "40012345",
      rupiah: 400_123,
      refundable: { units: "0", rupiah: 0 },
    });
  });

  it("records a claim and a refund the wallet made, once each", async () => {
    await activeLoan();
    const claim = mined(30, [{ eventName: "Claimed", amount: 40_000_000n }]);
    const first = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/claim-wallet`,
      { txHash: claim },
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as { walletTaken: number }).walletTaken).toBe(
      400_000,
    );
    await t.call(LENDER, "POST", `/direct-loans/${loanId}/claim-wallet`, {
      txHash: claim,
    });
    const others = await t.call(
      OTHER,
      "POST",
      `/direct-loans/${loanId}/claim-wallet`,
      { txHash: claim },
    );
    expect(others.status).toBe(403);
    const refund = mined(31, [{ eventName: "Refunded", amount: 1n }]);
    const wrongKind = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/claim-wallet`,
      { txHash: refund },
    );
    expect(await wrongKind.json()).toEqual({
      error: "NO_MATCHING_ONCHAIN_EVENT",
    });
    const entries = await t.db
      .select()
      .from(directBookEntries)
      .where(eq(directBookEntries.kind, "claimed"));
    expect(entries).toHaveLength(1);
  });

  it("records a refund of a cancelled request, and never refunds it into the saldo", async () => {
    await fundWallet(funded(40, 1_000_000));
    const cancel = await t.call(
      BORROWER,
      "POST",
      `/direct-loans/${loanId}/cancel`,
    );
    expect(cancel.status).toBe(200);
    expect(await saldo(LENDER)).toBe(0);
    await t.db
      .update(directLoans)
      .set({ chainStatus: "cancelled" })
      .where(eq(directLoans.id, loanId));
    fake.share = units(1_000_000);
    expect(
      await (
        await t.call(LENDER, "GET", `/direct-loans/${loanId}/claimable`)
      ).json(),
    ).toMatchObject({ refundable: { rupiah: 1_000_000 } });
    const refund = mined(41, [
      { eventName: "Refunded", amount: units(1_000_000) },
    ]);
    const response = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/refund-wallet`,
      { txHash: refund },
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { walletTaken: number }).walletTaken,
    ).toBe(1_000_000);
  });
});

describe("drift between the book and the database", () => {
  const chain = directChainOf({
    ...testConfig,
    directOnchain: true,
  }) as DirectChain;

  it("reports, and does not fix, a funded total the book does not have", async () => {
    await fundWallet(funded(50, 1_000_000));
    fake.loan = {
      status: 1,
      termWeeks: 4,
      startedAt: 0n,
      principal: units(PRINCIPAL),
      funded: units(600_000),
      totalDue: 0n,
      repaid: 0n,
    };
    await reconcileDirectChain(t.db, chain, book, TEST_NOW_MS);
    const row = await loanRow();
    expect(row.chainError).toBe(
      "drift: funded 100000000 in the database, 60000000 on chain",
    );
    expect(
      await t.db
        .select()
        .from(directContributions)
        .where(eq(directContributions.loanId, loanId)),
    ).toHaveLength(1);

    fake.loan = { ...fake.loan, funded: units(1_000_000) };
    await t.db
      .update(directLoans)
      .set({ chainError: null })
      .where(eq(directLoans.id, loanId));
    await reconcileDirectChain(t.db, chain, book, TEST_NOW_MS);
    expect((await loanRow()).chainError).toBeNull();
  });
});
