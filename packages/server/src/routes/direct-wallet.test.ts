/**
 * Stage 2: a lender funds a mirrored level 1 loan from their own wallet on
 * DirectLoanBook, claims returns and takes a refund there. The database learns
 * about it only from verified receipts. The chain is faked.
 */
import { GRADE_APR_BPS, loanTotals, toUnits } from "@lokartha/shared";
import { and, eq, isNull } from "drizzle-orm";
import { type Address, getAddress, type Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  directBookEntries,
  directBookTokens,
  directContributions,
  directIdentities,
  directInvoices,
  directLoans,
  directWalletReservations,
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
import {
  fundDirectLoan,
  payDirectLoan,
  RESERVATION_MS,
} from "../services/direct-loans";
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
  /** Who holds each invoice share token now; sold tokens change hands. */
  owners: new Map<string, Address>(),
  tokenClaimable: new Map<string, bigint>(),
  tokenValue: new Map<string, bigint>(),
};
const book: DirectBookGateway = {
  receipt: async (h) => fake.receipts.get(h.toLowerCase() as Hex) ?? null,
  claimable: async () => fake.claimable,
  shareOf: async () => fake.share,
  loanOf: async () => {
    if (!fake.loan) throw new Error("no loan");
    return fake.loan;
  },
  invoiceOf: async () => {
    throw new Error("no invoice");
  },
  tokenOwner: async (_sft, id) => fake.owners.get(id.toString()) ?? null,
  tokenValue: async (_sft, id) => fake.tokenValue.get(id.toString()) ?? 0n,
  tokenClaimable: async (_book, id) =>
    fake.tokenClaimable.get(id.toString()) ?? 0n,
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
      tokenId: null,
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
  fake.owners.clear();
  fake.tokenClaimable.clear();
  fake.tokenValue.clear();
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
      tenorDays: 120,
      installmentDays: 30,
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

describe("a share funded from the saldo wallet (SALDO_ONCHAIN)", () => {
  const SALDO = getAddress("0x5555555555555555555555555555555555555555");

  it("records it as the saldo wallet's, by the address the book names", async () => {
    await t.db
      .update(users)
      .set({ saldoAddress: SALDO })
      .where(eq(users.privyDid, LENDER));
    const tx = funded(41, 1_000_000, { lender: SALDO });
    expect((await fundWallet(tx)).status).toBe(200);
    const [row] = await t.db
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(row).toMatchObject({ source: "wallet", walletAddress: SALDO });
  });

  it("still refuses a wallet that is not the user's", async () => {
    const tx = funded(42, 1_000_000, {
      lender: getAddress("0x9999999999999999999999999999999999999999"),
    });
    expect((await fundWallet(tx)).status).toBe(403);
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
      { amount: 3_000_000, aprBps: GRADE_APR_BPS.A, riskAccepted: true },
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
      tokens: [],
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
      termMonths: 4,
      aprBps: GRADE_APR_BPS.A,
      startedAt: 0n,
      principal: units(PRINCIPAL),
      funded: units(600_000),
      totalDue: units(5_300_000),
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

describe("holding room for a wallet before it sends (race 1 and 2)", () => {
  const reserve = (amount: number, did = LENDER) =>
    t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet/reserve`, {
      amount,
      aprBps: GRADE_APR_BPS.A,
    });
  const saldoFund = async (amount: number, nowMs = TEST_NOW_MS) => {
    const [row] = await t.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.privyDid, SALDO_LENDER));
    return fundDirectLoan(t.db, {
      loanId,
      userId: row?.id ?? "",
      amount,
      aprBps: GRADE_APR_BPS.A,
      riskAccepted: true,
      nowMs,
    });
  };

  it("keeps reserved room away from saldo shares and other wallets", async () => {
    const saldoLender = await account(SALDO_LENDER, "lender", null);
    await credit(t.db, {
      userId: saldoLender,
      kind: "topup",
      amount: 5_000_000,
    });
    const held = await reserve(4_000_000);
    expect(held.status).toBe(201);
    expect(await held.json()).toMatchObject({ amount: 4_000_000 });
    await expect(saldoFund(2_000_000)).rejects.toMatchObject({
      code: "FUNDING_EXCEEDED",
    });
    expect((await reserve(2_000_000, OTHER)).status).toBe(409);
    // What is left beside the reservation is still open to anyone.
    expect((await saldoFund(1_000_000)).funded).toBe(1_000_000);
  });

  it("lets the room go after ten minutes, and the wallet share uses it up", async () => {
    const saldoLender = await account(SALDO_LENDER, "lender", null);
    await credit(t.db, {
      userId: saldoLender,
      kind: "topup",
      amount: 5_000_000,
    });
    await reserve(4_000_000);
    const later = TEST_NOW_MS + RESERVATION_MS + 1;
    expect((await saldoFund(2_000_000, later)).funded).toBe(2_000_000);

    // The clock of the routes is fixed: let the first one lapse by hand.
    await t.db
      .update(directWalletReservations)
      .set({ expiresAt: new Date(TEST_NOW_MS - 1) });
    expect((await reserve(2_000_000, OTHER)).status).toBe(201);
    const response = await fundWallet(
      funded(60, 2_000_000, { lender: OTHER_WALLET }),
      OTHER,
    );
    expect(response.status).toBe(200);
    const [used] = await t.db
      .select()
      .from(directWalletReservations)
      .where(isNull(directWalletReservations.consumedAt));
    expect(used?.expiresAt.getTime()).toBe(TEST_NOW_MS - 1);
    // Used up: the last Rp1m is free again.
    expect((await saldoFund(1_000_000)).funded).toBe(5_000_000);
  });

  it("refuses a reservation on a request that is not on the book", async () => {
    await t.db
      .update(directLoans)
      .set({ chainStatus: "opening" })
      .where(eq(directLoans.id, loanId));
    expect(await (await reserve(1_000_000)).json()).toEqual({
      error: "LOAN_NOT_ON_CHAIN",
    });
  });
});

describe("an invoice share from the wallet (stage 3)", () => {
  const INVOICE_BOOK = getAddress("0x7777777777777777777777777777777777777777");
  const SFT = getAddress("0x8888888888888888888888888888888888888888");
  const ADVANCE = 56_000_000;
  const today = new Date(TEST_NOW_MS).toISOString().slice(0, 10);
  const dueDate = new Date(Date.parse(`${today}T00:00:00Z`) + 45 * 86_400_000)
    .toISOString()
    .slice(0, 10);

  /** Turns the loan into a listed invoice mirrored on InvoiceBook. */
  beforeEach(async () => {
    await t.db
      .update(directLoans)
      .set({
        product: "invoice",
        requested: ADVANCE,
        principal: ADVANCE,
        tenorDays: 45,
        chainBook: INVOICE_BOOK,
        chainToken: SFT,
        chainTotalDue: String(units(ADVANCE + 2_000_000)),
      })
      .where(eq(directLoans.id, loanId));
    await t.db.insert(directInvoices).values({
      loanId,
      invoiceHmac: "hmac-wallet",
      buyerName: "PT Pembeli",
      amount: 80_000_000,
      issueDate: today,
      dueDate,
      buyerPayments: 6,
      claimId: "inv-claim-wallet",
    });
  });
  const onBook = (
    n: number,
    events: Array<Partial<BookEvent> & Pick<BookEvent, "eventName">>,
    from: Address = WALLET,
  ) =>
    mined(
      n,
      events.map((event) => ({ address: INVOICE_BOOK, ...event })),
      { to: INVOICE_BOOK, from },
    );
  const claimable = async (did: string) =>
    (await (
      await t.call(did, "GET", `/direct-loans/${loanId}/claimable`)
    ).json()) as {
      rupiah: number;
      refundable: { rupiah: number };
      tokens: Array<{ tokenId: string; claimable: { rupiah: number } }>;
    };

  it("holds room for an invoice too", async () => {
    const held = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/fund-wallet/reserve`,
      { amount: 20_000_000 },
    );
    expect(held.status).toBe(201);
  });

  it("takes no rate, being priced by its grade", async () => {
    const response = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/fund-wallet/reserve`,
      { amount: 20_000_000, aprBps: 900 },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    expect(await t.db.select().from(directWalletReservations)).toEqual([]);
  });

  it("records the share with the token the wallet got", async () => {
    const tx = onBook(60, [
      { eventName: "Funded", amount: units(20_000_000), tokenId: 42n },
    ]);
    const response = await fundWallet(tx);
    expect(response.status).toBe(200);
    const [share] = await t.db
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId));
    expect(share).toMatchObject({ source: "wallet", tokenId: "42" });
    const tokens = await t.db.select().from(directBookTokens);
    expect(tokens).toEqual([
      expect.objectContaining({
        tokenId: "42",
        holder: "wallet",
        units: String(units(20_000_000)),
      }),
    ]);
    // Recorded once.
    expect((await fundWallet(tx)).status).toBe(200);
    expect(await t.db.select().from(directBookTokens)).toHaveLength(1);
  });

  it("lets whoever holds the token now claim it, read from the chain", async () => {
    await fundWallet(
      onBook(61, [
        { eventName: "Funded", amount: units(20_000_000), tokenId: 42n },
      ]),
    );
    fake.owners.set("42", WALLET);
    fake.tokenClaimable.set("42", units(20_700_000));
    expect(await claimable(LENDER)).toMatchObject({
      rupiah: 20_700_000,
      tokens: [{ tokenId: "42", claimable: { rupiah: 20_700_000 } }],
    });
    expect((await claimable(OTHER)).tokens).toEqual([]);

    // The lender sold the token to another wallet.
    fake.owners.set("42", OTHER_WALLET);
    expect(await claimable(LENDER)).toMatchObject({ rupiah: 0, tokens: [] });
    expect(await claimable(OTHER)).toMatchObject({
      rupiah: 20_700_000,
      tokens: [{ tokenId: "42" }],
    });

    // InvoiceBook's Claimed names the token and its holder, not the loan.
    const claim = onBook(
      62,
      [
        {
          eventName: "Claimed",
          id: null,
          tokenId: 42n,
          lender: OTHER_WALLET,
          amount: units(20_700_000),
        },
      ],
      OTHER_WALLET,
    );
    expect(
      (
        await t.call(LENDER, "POST", `/direct-loans/${loanId}/claim-wallet`, {
          txHash: claim,
        })
      ).status,
    ).toBe(403);
    const bought = await t.call(
      OTHER,
      "POST",
      `/direct-loans/${loanId}/claim-wallet`,
      { txHash: claim },
    );
    expect(bought.status).toBe(200);
    const [entry] = await t.db
      .select()
      .from(directBookEntries)
      .where(eq(directBookEntries.txHash, claim));
    expect(entry).toMatchObject({ kind: "claimed", tokenId: "42" });

    // A claim of a token from another invoice is not this loan's.
    const stranger = onBook(
      63,
      [
        {
          eventName: "Claimed",
          id: null,
          tokenId: 999n,
          lender: OTHER_WALLET,
          amount: 1n,
        },
      ],
      OTHER_WALLET,
    );
    expect(
      await (
        await t.call(OTHER, "POST", `/direct-loans/${loanId}/claim-wallet`, {
          txHash: stranger,
        })
      ).json(),
    ).toEqual({ error: "NO_MATCHING_ONCHAIN_EVENT" });
  });

  it("refunds a cancelled invoice's token to its holder", async () => {
    await fundWallet(
      onBook(64, [
        { eventName: "Funded", amount: units(20_000_000), tokenId: 43n },
      ]),
    );
    await t.db
      .update(directLoans)
      .set({ chainStatus: "cancelled" })
      .where(eq(directLoans.id, loanId));
    fake.owners.set("43", WALLET);
    fake.tokenValue.set("43", units(20_000_000));
    expect(await claimable(LENDER)).toMatchObject({
      refundable: { rupiah: 20_000_000 },
    });
    const refund = onBook(65, [
      { eventName: "Refunded", tokenId: 43n, amount: units(20_000_000) },
    ]);
    const response = await t.call(
      LENDER,
      "POST",
      `/direct-loans/${loanId}/refund-wallet`,
      { txHash: refund },
    );
    expect(response.status).toBe(200);
    const [entry] = await t.db
      .select()
      .from(directBookEntries)
      .where(eq(directBookEntries.txHash, refund));
    expect(entry).toMatchObject({ kind: "refunded", tokenId: "43" });
  });
});

describe("the rate of a wallet share", () => {
  /** The request as it is before any lender names a rate. */
  const unrated = () =>
    t.db
      .update(directLoans)
      .set({ aprBps: null })
      .where(eq(directLoans.id, loanId));
  const rateSet = (aprBps: number, extra: Partial<BookEvent> = {}) => ({
    eventName: "RateSet" as const,
    aprBps,
    ...extra,
  });
  const reserve = (amount: number, aprBps: number | undefined, did = LENDER) =>
    t.call(did, "POST", `/direct-loans/${loanId}/fund-wallet/reserve`, {
      amount,
      ...(aprBps === undefined ? {} : { aprBps }),
    });

  it("takes the rate from the chain for a first share, from its RateSet", async () => {
    await unrated();
    const tx = mined(70, [
      rateSet(1_100),
      { eventName: "Funded", amount: units(1_000_000) },
    ]);
    const response = await fundWallet(tx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      aprBps: 1_100,
      rateBounds: null,
    });
    const row = await loanRow();
    expect(row.aprBps).toBe(1_100);
    expect(row.chainError).toBeNull();
  });

  it("asks the book when the receipt has no RateSet", async () => {
    await unrated();
    fake.loan = {
      status: 1,
      termMonths: 4,
      aprBps: 1_000,
      startedAt: 0n,
      principal: units(PRINCIPAL),
      funded: units(1_000_000),
      totalDue: units(5_300_000),
      repaid: 0n,
    };
    expect((await fundWallet(funded(71, 1_000_000))).status).toBe(200);
    expect((await loanRow()).aprBps).toBe(1_000);
  });

  it("fixes the schedule at the chain's rate when the first share fills the loan", async () => {
    await unrated();
    const tx = mined(72, [
      rateSet(1_100),
      { eventName: "Funded", amount: units(PRINCIPAL) },
      { eventName: "Activated", lender: null, amount: units(PRINCIPAL) },
    ]);
    const response = await fundWallet(tx);
    const view = (await response.json()) as {
      status: string;
      aprBps: number;
      totalDue: number;
      installments: Array<{ principal: number; interest: number }>;
    };
    expect(view).toMatchObject({ status: "active", aprBps: 1_100 });
    expect(view.installments).toHaveLength(4);
    const due = Number(
      loanTotals(toUnits(PRINCIPAL), 1_100, 4).totalDue / 100n,
    );
    expect(
      view.installments.reduce((a, r) => a + r.principal + r.interest, 0),
    ).toBe(due);
    expect(view.totalDue).toBe(due);
  });

  it("refuses a first share when the book cannot say what rate it has", async () => {
    await unrated();
    fake.loan = {
      status: 1,
      termMonths: 4,
      aprBps: 0,
      startedAt: 0n,
      principal: units(PRINCIPAL),
      funded: 0n,
      totalDue: 0n,
      repaid: 0n,
    };
    const response = await fundWallet(funded(73, 1_000_000));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "CHAIN_STATE_MISMATCH" });
    expect(await loanRowShares()).toBe(0);
  });

  it("records a share whose rate differs from the database's, says drift, and takes the book's rate", async () => {
    // The database says 9%; the book was fixed at 10% by the first wallet.
    const tx = mined(74, [
      rateSet(1_000),
      { eventName: "Funded", amount: units(1_000_000) },
    ]);
    const response = await fundWallet(tx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ aprBps: 1_000 });
    const row = await loanRow();
    // The loan is still collecting: nobody is asked for a rate the book refuses.
    expect(row.aprBps).toBe(1_000);
    expect(row.chainError).toBe(
      "drift: rate 900 in the database, 1000 on chain",
    );
    expect(await loanRowShares()).toBe(1);
  });

  it("leaves a started loan's schedule at its own rate, with the note", async () => {
    const tx = mined(78, [
      rateSet(1_000),
      { eventName: "Funded", amount: units(PRINCIPAL) },
      { eventName: "Activated", lender: null, amount: units(PRINCIPAL) },
    ]);
    // Another share filled it in the database first.
    await t.db
      .update(directLoans)
      .set({ status: "active", fundedAt: new Date(TEST_NOW_MS) })
      .where(eq(directLoans.id, loanId));
    expect((await fundWallet(tx)).status).toBe(200);
    const row = await loanRow();
    expect(row.aprBps).toBe(900);
    expect(row.chainError).toMatch(/rate 900 in the database, 1000 on chain/);
  });

  it("asks of the next lender the rate the book has now", async () => {
    await fundWallet(
      mined(79, [
        rateSet(1_000),
        { eventName: "Funded", amount: units(1_000_000) },
      ]),
    );
    expect((await reserve(1_000_000, 900, OTHER)).status).toBe(409);
    expect((await reserve(1_000_000, 1_000, OTHER)).status).toBe(201);
  });

  it("finds that drift in the book too, when the receipt has no RateSet", async () => {
    fake.loan = {
      status: 1,
      termMonths: 4,
      aprBps: 1_000,
      startedAt: 0n,
      principal: units(PRINCIPAL),
      funded: units(1_000_000),
      totalDue: units(5_300_000),
      repaid: 0n,
    };
    expect((await fundWallet(funded(75, 1_000_000))).status).toBe(200);
    expect(await loanRow()).toMatchObject({ aprBps: 1_000 });
    expect((await loanRow()).chainError).toMatch(
      /^drift: rate 900 in the database, 1000 on chain/,
    );
  });

  it("says nothing when both agree", async () => {
    fake.loan = {
      status: 1,
      termMonths: 4,
      aprBps: 900,
      startedAt: 0n,
      principal: units(PRINCIPAL),
      funded: units(1_000_000),
      totalDue: units(5_300_000),
      repaid: 0n,
    };
    expect((await fundWallet(funded(76, 1_000_000))).status).toBe(200);
    expect((await loanRow()).chainError).toBeNull();
  });

  describe("held by a reservation", () => {
    it("shows the rate it holds to the others, and only that", async () => {
      await unrated();
      await reserve(1_000_000, 1_000);
      const seen = async (did: string) =>
        (
          (await (await t.call(did, "GET", "/direct-loans")).json()) as {
            open: Array<Record<string, unknown>>;
          }
        ).open[0];
      const other = await seen(OTHER);
      expect(other).toMatchObject({ aprBps: null, heldAprBps: 1_000 });
      expect(JSON.stringify(other)).not.toContain(WALLET);
      // The holder is not "another lender".
      expect(await seen(LENDER)).toMatchObject({ heldAprBps: null });
      // Once it lapses it holds nothing.
      await t.db
        .update(directWalletReservations)
        .set({ expiresAt: new Date(TEST_NOW_MS - 1) });
      expect(await seen(OTHER)).toMatchObject({ heldAprBps: null });
    });

    it("is kept on the reservation and does not set the loan's rate", async () => {
      await unrated();
      const held = await reserve(1_000_000, 1_000);
      expect(held.status).toBe(201);
      expect(await held.json()).toMatchObject({
        amount: 1_000_000,
        aprBps: 1_000,
      });
      const [row] = await t.db.select().from(directWalletReservations);
      expect(row?.aprBps).toBe(1_000);
      expect((await loanRow()).aprBps).toBeNull();
    });

    it("binds every other lender while it is live", async () => {
      await unrated();
      await reserve(1_000_000, 1_000);
      const other = await reserve(1_000_000, 1_100, OTHER);
      expect(other.status).toBe(409);
      expect(await other.json()).toEqual({ error: "RATE_MISMATCH" });
      expect((await reserve(1_000_000, undefined, OTHER)).status).toBe(409);
      expect((await reserve(1_000_000, 1_000, OTHER)).status).toBe(201);
    });

    it("lets the holder name another rate when they ask again", async () => {
      await unrated();
      await reserve(1_000_000, 1_000);
      expect((await reserve(1_000_000, 1_100)).status).toBe(201);
    });

    it("lets go of the rate when it lapses unused", async () => {
      await unrated();
      await reserve(1_000_000, 1_000);
      await t.db
        .update(directWalletReservations)
        .set({ expiresAt: new Date(TEST_NOW_MS - 1) });
      expect((await loanRow()).aprBps).toBeNull();
      expect((await reserve(1_000_000, 800, OTHER)).status).toBe(201);
    });

    it("lets go of the rate once its share is recorded at the book's own", async () => {
      await unrated();
      await reserve(1_000_000, 1_000);
      const tx = mined(77, [
        rateSet(1_000),
        { eventName: "Funded", amount: units(1_000_000) },
      ]);
      expect((await fundWallet(tx)).status).toBe(200);
      expect((await loanRow()).aprBps).toBe(1_000);
      // The loan has the rate now: later reservations must name it.
      expect((await reserve(1_000_000, 900, OTHER)).status).toBe(409);
      expect((await reserve(1_000_000, 1_000, OTHER)).status).toBe(201);
    });

    it("needs a rate in range from whoever names it first", async () => {
      await unrated();
      for (const aprBps of [700, 1_201, undefined]) {
        const response = await reserve(1_000_000, aprBps);
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ error: "RATE_OUT_OF_RANGE" });
      }
      expect(await t.db.select().from(directWalletReservations)).toEqual([]);
    });

    it("must name the loan's own rate once it has one", async () => {
      expect(await (await reserve(1_000_000, 1_000)).json()).toEqual({
        error: "RATE_MISMATCH",
      });
      expect((await reserve(1_000_000, 900)).status).toBe(201);
    });

    it("binds a saldo share, which would set the loan's rate in the same breath", async () => {
      await unrated();
      const saldoLender = await account(SALDO_LENDER, "lender", null);
      await credit(t.db, {
        userId: saldoLender,
        kind: "topup",
        amount: 2_000_000,
      });
      await reserve(1_000_000, 1_000);
      const fundSaldo = (aprBps: number) =>
        t.call(SALDO_LENDER, "POST", `/direct-loans/${loanId}/fund`, {
          amount: 1_000_000,
          aprBps,
          riskAccepted: true,
        });
      expect(await (await fundSaldo(1_100)).json()).toEqual({
        error: "RATE_MISMATCH",
      });
      expect((await fundSaldo(1_000)).status).toBe(200);
      expect((await loanRow()).aprBps).toBe(1_000);
    });
  });
});

async function loanRowShares(): Promise<number> {
  return (
    await t.db
      .select()
      .from(directContributions)
      .where(eq(directContributions.loanId, loanId))
  ).length;
}
